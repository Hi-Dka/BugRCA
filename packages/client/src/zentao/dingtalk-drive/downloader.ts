import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Download, type Locator, type Page } from 'playwright';
import { logger } from '@bugrca/shared';
import { ZenTaoError } from '../errors/ZenTaoError';
import {
    findVisibleLocator,
    resolveDingTalkSelectors,
    sleepWithAbort,
    waitForVisibleLocator,
} from './selectors';
import {
    type DingTalkQrCodeEvent,
    type DownloadDingTalkFileOptions,
    type DownloadDingTalkFileResult,
} from './types';

const log = logger.tag('DingTalkDrive');

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_QR_SCAN_TIMEOUT_MS = 120_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;
const PASSWORD_PROBE_MS = 3_000;

/**
 * Validates the DingTalk Drive share URL and ensures it uses `http:` or `https:`.
 *
 * @param rawUrl - Raw share URL string.
 * @returns Normalized URL string.
 */
function validateShareUrl(rawUrl: string): string {
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
        throw new ZenTaoError('DingTalk Drive share URL must be a non-empty string');
    }
    let parsed: URL;
    try {
        parsed = new URL(rawUrl.trim());
    } catch (error) {
        throw new ZenTaoError(`Invalid DingTalk Drive share URL: ${rawUrl}`, undefined, error);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ZenTaoError(`Unsupported DingTalk Drive URL protocol: ${parsed.protocol}`);
    }
    return parsed.toString();
}

/**
 * Sanitizes a browser-suggested filename into a safe single path segment.
 *
 * @param suggested - Raw filename reported by Playwright `Download.suggestedFilename()`.
 * @returns A safe non-empty filename without directory traversal segments.
 */
function sanitizeFilename(suggested: string): string {
    const base = path.basename(suggested.trim()).replace(/[\\/:*?"<>|\r\n]+/g, '_');
    return base.length > 0 && base !== '.' && base !== '..' ? base : `dingtalk-download-${Date.now()}`;
}

/**
 * Checks whether a file path exists and is readable on disk.
 *
 * @param filePath - Path to test.
 * @returns `true` if the path is accessible, otherwise `false`.
 */
async function fileExists(filePath: string): Promise<boolean> {
    try {
        await access(filePath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Throws an aborted `ZenTaoError` if the optional `AbortSignal` has already fired.
 *
 * @param signal - Optional abort signal.
 */
function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new ZenTaoError('DingTalk Drive download aborted');
    }
}

/**
 * Captures a PNG screenshot of the detected QR code (or fallback modal), optionally saves it to disk, and invokes `onQrCode`.
 *
 * @param page - Playwright page displaying the QR prompt.
 * @param qrLocator - Visible QR code or modal locator to screenshot.
 * @param options - Download options carrying `qrCodeSavePath` and `onQrCode`.
 * @returns The saved PNG path if `qrCodeSavePath` was provided.
 */
async function captureAndEmitQrCode(
    page: Page,
    qrLocator: Locator,
    fallbackLocator: Locator,
    options: DownloadDingTalkFileOptions,
): Promise<string | undefined> {
    let imageBuffer: Buffer;
    try {
        imageBuffer = await qrLocator.screenshot({
            type: 'png',
            timeout: 5_000,
            animations: 'disabled',
        });
    } catch (primaryErr) {
        log.warn(
            `Primary QR element screenshot failed, falling back to modal/page screenshot: ${primaryErr instanceof Error ? primaryErr.message : String(primaryErr)}`,
        );
        try {
            imageBuffer = await fallbackLocator.screenshot({
                type: 'png',
                timeout: 5_000,
                animations: 'disabled',
            });
        } catch {
            imageBuffer = await page.screenshot({
                type: 'png',
                timeout: 5_000,
                animations: 'disabled',
            });
        }
    }
    let savedPath: string | undefined;

    if (options.qrCodeSavePath && options.qrCodeSavePath.trim().length > 0) {
        savedPath = path.resolve(options.qrCodeSavePath);
        await mkdir(path.dirname(savedPath), { recursive: true });
        await writeFile(savedPath, imageBuffer);
        log.info(`Saved DingTalk QR code screenshot to ${savedPath}`);
    }

    const pageTitle = await page.title().catch(() => '');
    const event: DingTalkQrCodeEvent = {
        imageBuffer,
        mimeType: 'image/png',
        pageUrl: page.url(),
        pageTitle,
    };
    if (savedPath !== undefined) {
        event.savedPath = savedPath;
    }

    if (options.onQrCode) {
        await options.onQrCode(event);
    }

    return savedPath;
}

/**
 * Persists browser cookies and storage to `storageStatePath` when configured.
 *
 * @param context - Active Playwright browser context.
 * @param storageStatePath - Optional file path for saving storage state.
 */
async function persistStorageState(
    context: BrowserContext,
    storageStatePath: string | undefined,
): Promise<void> {
    if (!storageStatePath || storageStatePath.trim().length === 0) {
        return;
    }
    const resolved = path.resolve(storageStatePath);
    await mkdir(path.dirname(resolved), { recursive: true });
    await context.storageState({ path: resolved });
    log.info(`Saved DingTalk Drive storage state to ${resolved}`);
}

/**
 * Sums the current byte size of files inside `stagingDir` so large downloads can report real-time disk progress.
 *
 * @param stagingDir - Chromium `downloadsPath` directory for the active download.
 * @returns Total bytes currently written in `stagingDir`.
 */
async function readStagingDirBytes(stagingDir: string): Promise<number> {
    try {
        const entries = await readdir(stagingDir);
        let total = 0;
        for (const entry of entries) {
            const info = await stat(path.join(stagingDir, entry)).catch(() => undefined);
            if (info?.isFile()) {
                total += info.size;
            }
        }
        return total;
    } catch {
        return 0;
    }
}

/**
 * Saves a Playwright `Download` atomically via a temporary file on the destination filesystem and returns final path and byte size.
 *
 * @param download - Active Playwright download handle.
 * @param options - Download options specifying `destPath` or `destDir`.
 * @param stagingDir - Same-filesystem Chromium `downloadsPath` directory used for progress reporting.
 * @returns Final destination path, suggested filename, and bytes written.
 */
async function saveDownloadAtomically(
    download: Download,
    options: DownloadDingTalkFileOptions,
    stagingDir: string,
): Promise<{ path: string; suggestedFilename: string; bytesWritten: number }> {
    const suggestedFilename = sanitizeFilename(download.suggestedFilename());
    const finalPath =
        options.destPath && options.destPath.trim().length > 0
            ? path.resolve(options.destPath)
            : path.resolve(options.destDir!, suggestedFilename);

    const destDir = path.dirname(finalPath);
    const tempPath = path.join(destDir, `.${path.basename(finalPath)}.${randomUUID()}.tmp`);

    await mkdir(destDir, { recursive: true });
    let tempCreated = false;
    const startedAt = Date.now();
    const progressTimer = setInterval(() => {
        void readStagingDirBytes(stagingDir).then((bytes) => {
            const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
            const mb = (bytes / (1024 * 1024)).toFixed(1);
            log.info(
                `DingTalk Drive download in progress: ${suggestedFilename} (${mb} MB, ${elapsedSec}s elapsed)...`,
            );
        });
    }, 10_000);
    progressTimer.unref();

    try {
        // Wait for Chromium to finish streaming into `stagingDir`, then move on the same filesystem.
        const downloadedPath = await download.path();
        if (downloadedPath) {
            await rename(downloadedPath, tempPath);
        } else {
            await download.saveAs(tempPath);
        }
        tempCreated = true;
        const info = await stat(tempPath);
        await rename(tempPath, finalPath);
        tempCreated = false;
        return {
            path: finalPath,
            suggestedFilename,
            bytesWritten: info.size,
        };
    } catch (error) {
        if (tempCreated) {
            await rm(tempPath, { force: true }).catch(() => undefined);
        }
        throw new ZenTaoError(
            `Failed saving DingTalk Drive download to ${finalPath}: ${error instanceof Error ? error.message : String(error)}`,
            undefined,
            error,
        );
    } finally {
        clearInterval(progressTimer);
    }
}

/**
 * Downloads a file from a DingTalk Drive share link using Playwright.
 * Opens the share link, fills the extraction password when prompted, clicks the download button, captures any QR code authentication popup via `onQrCode`/`qrCodeSavePath`, and saves the downloaded file atomically.
 *
 * @param options - DingTalk Drive download parameters including `url`, destination (`destPath` or `destDir`), optional `password`, QR callback, and browser settings.
 * @returns Metadata about the downloaded file and whether QR authentication was triggered.
 */
export async function downloadDingTalkFile(
    options: DownloadDingTalkFileOptions,
): Promise<DownloadDingTalkFileResult> {
    const shareUrl = validateShareUrl(options.url);
    const hasDestPath = typeof options.destPath === 'string' && options.destPath.trim().length > 0;
    const hasDestDir = typeof options.destDir === 'string' && options.destDir.trim().length > 0;
    if (!hasDestPath && !hasDestDir) {
        throw new ZenTaoError('Either destPath or destDir must be provided for DingTalk Drive download');
    }

    throwIfAborted(options.signal);

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const qrScanTimeoutMs = options.qrScanTimeoutMs ?? DEFAULT_QR_SCAN_TIMEOUT_MS;
    const downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    const selectors = resolveDingTalkSelectors(options.selectors);

    const targetDir = hasDestPath
        ? path.dirname(path.resolve(options.destPath!))
        : path.resolve(options.destDir!);
    const stagingDir = path.join(targetDir, `.dingtalk-tmp-${randomUUID()}`);

    let browser: Browser | undefined;
    let context: BrowserContext | undefined;

    const onAbort = (): void => {
        void browser?.close().catch(() => undefined);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
        await mkdir(stagingDir, { recursive: true });

        const launchOptions: Parameters<typeof chromium.launch>[0] = {
            headless: options.headless ?? true,
            downloadsPath: stagingDir,
        };
        if (options.executablePath && options.executablePath.trim().length > 0) {
            launchOptions.executablePath = options.executablePath.trim();
        }
        browser = await chromium.launch(launchOptions);

        const contextOptions: Parameters<Browser['newContext']>[0] = {
            acceptDownloads: true,
        };
        if (
            options.storageStatePath &&
            options.storageStatePath.trim().length > 0 &&
            (await fileExists(path.resolve(options.storageStatePath)))
        ) {
            contextOptions.storageState = path.resolve(options.storageStatePath);
        }
        context = await browser.newContext(contextOptions);

        const page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);

        log.info(`Opening DingTalk Drive share link: ${shareUrl}`);
        await page.goto(shareUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        throwIfAborted(options.signal);

        // Step 1: Handle extraction password prompt if present.
        const passwordInput = await waitForVisibleLocator(
            page,
            selectors.passwordInput,
            Math.min(PASSWORD_PROBE_MS, timeoutMs),
            true,
            options.signal,
        );
        if (passwordInput) {
            const password = options.password?.trim();
            if (!password) {
                throw new ZenTaoError('DingTalk Drive share requires a password, but none was provided');
            }
            log.info('Filling DingTalk Drive share password');
            await passwordInput.fill(password);
            // Two-step pages show a dedicated submit button; single-step pages (like space.dingtalk.com)
            // submit directly when the Download button is clicked in Step 2.
            const submitButton = await findVisibleLocator(page, selectors.passwordSubmit, true);
            if (submitButton) {
                await submitButton.click();
                await page
                    .waitForLoadState('domcontentloaded', { timeout: timeoutMs })
                    .catch(() => undefined);
            }
            throwIfAborted(options.signal);
        }

        // Step 2: Watch for download start while clicking download / handling QR auth.
        let resolvedDownload: Download | undefined;
        const downloadPromise = new Promise<Download>((resolve) => {
            page.once('download', (dl) => {
                resolvedDownload = dl;
                log.info(`DingTalk Drive download started: ${dl.suggestedFilename()}`);
                resolve(dl);
            });
        });

        const downloadButton = await waitForVisibleLocator(
            page,
            selectors.downloadButton,
            timeoutMs,
            true,
            options.signal,
        );
        if (downloadButton) {
            log.info('Clicking DingTalk Drive download button');
            await downloadButton.click();
        } else {
            // Some DingTalk links gate the file view itself behind QR login.
            const upfrontQr = await findVisibleLocator(
                page,
                [...selectors.qrCode, ...selectors.qrModal],
                true,
            );
            if (!upfrontQr) {
                throw new ZenTaoError(
                    'Could not locate a download button or QR login prompt on the DingTalk Drive page',
                );
            }
        }

        let qrAuthTriggered = false;
        let qrCodeSavedPath: string | undefined;

        const firstEvent = await Promise.race([
            downloadPromise.then((dl) => ({ kind: 'download' as const, download: dl })),
            waitForVisibleLocator(
                page,
                [...selectors.qrCode, ...selectors.qrModal],
                Math.min(timeoutMs, downloadTimeoutMs),
                true,
                options.signal,
            ).then((locator) => ({ kind: 'qr' as const, locator })),
        ]);

        throwIfAborted(options.signal);

        if (firstEvent.kind === 'qr' && firstEvent.locator) {
            qrAuthTriggered = true;
            // Give embedded login iframes (e.g. login2.dingtalk.com) a brief moment to render the QR canvas/image.
            const qrElement =
                (await waitForVisibleLocator(
                    page,
                    selectors.qrCode,
                    Math.min(3_000, timeoutMs),
                    true,
                    options.signal,
                )) ?? firstEvent.locator;
            await sleepWithAbort(300, options.signal);
            qrCodeSavedPath = await captureAndEmitQrCode(
                page,
                qrElement,
                firstEvent.locator,
                options,
            );

            // Wait for QR auth to complete (either download starts directly or QR modal closes).
            const qrDeadline = Date.now() + qrScanTimeoutMs;
            while (!resolvedDownload && Date.now() < qrDeadline) {
                throwIfAborted(options.signal);
                const stillShowingQr = await findVisibleLocator(
                    page,
                    [...selectors.qrCode, ...selectors.qrModal],
                    true,
                );
                if (!stillShowingQr) {
                    break;
                }
                await sleepWithAbort(300, options.signal);
            }

            throwIfAborted(options.signal);

            if (!resolvedDownload) {
                const stillShowingQr = await findVisibleLocator(
                    page,
                    [...selectors.qrCode, ...selectors.qrModal],
                    true,
                );
                if (stillShowingQr) {
                    throw new ZenTaoError(
                        `Timed out waiting for DingTalk QR code scan after ${qrScanTimeoutMs}ms`,
                    );
                }

                await persistStorageState(context, options.storageStatePath);
                await options.onQrVerified?.();

                // Scanning QR often redirects/reloads the share page, clearing the password input.
                const postQrPasswordInput = await waitForVisibleLocator(
                    page,
                    selectors.passwordInput,
                    Math.min(2_000, timeoutMs),
                    true,
                    options.signal,
                );
                if (postQrPasswordInput && options.password?.trim()) {
                    const currentVal = await postQrPasswordInput.inputValue().catch(() => '');
                    if (currentVal.trim().length === 0) {
                        log.info('Re-filling DingTalk Drive share password after QR authentication');
                        await postQrPasswordInput.fill(options.password.trim());
                        const submitBtn = await findVisibleLocator(
                            page,
                            selectors.passwordSubmit,
                            true,
                        );
                        if (submitBtn) {
                            await submitBtn.click();
                        }
                    }
                }

                // If scanning closed the modal without auto-starting the download, click download again.
                const retryBtn = await waitForVisibleLocator(
                    page,
                    selectors.downloadButton,
                    Math.min(5_000, timeoutMs),
                    true,
                    options.signal,
                );
                if (retryBtn && !resolvedDownload) {
                    log.info('Re-clicking DingTalk Drive download button after QR authentication');
                    await retryBtn.click();
                }
            } else {
                await persistStorageState(context, options.storageStatePath);
                await options.onQrVerified?.();
            }
        }

        const download =
            resolvedDownload ??
            (await Promise.race([
                downloadPromise,
                sleepWithAbort(downloadTimeoutMs, options.signal).then(() => {
                    throwIfAborted(options.signal);
                    throw new ZenTaoError(
                        `Timed out waiting for DingTalk Drive download after ${downloadTimeoutMs}ms`,
                    );
                }),
            ]));

        const saved = await saveDownloadAtomically(download, options, stagingDir);
        await persistStorageState(context, options.storageStatePath);

        log.info(
            `Downloaded DingTalk Drive file (${saved.bytesWritten} bytes) to ${saved.path} (qrAuthTriggered=${qrAuthTriggered})`,
        );

        const result: DownloadDingTalkFileResult = {
            path: saved.path,
            suggestedFilename: saved.suggestedFilename,
            bytesWritten: saved.bytesWritten,
            qrAuthTriggered,
        };
        if (qrCodeSavedPath !== undefined) {
            result.qrCodeSavedPath = qrCodeSavedPath;
        }
        return result;
    } catch (error) {
        if (error instanceof ZenTaoError) {
            throw error;
        }
        if (options.signal?.aborted) {
            throw new ZenTaoError('DingTalk Drive download aborted', undefined, error);
        }
        throw new ZenTaoError(
            `DingTalk Drive download failed: ${error instanceof Error ? error.message : String(error)}`,
            undefined,
            error,
        );
    } finally {
        options.signal?.removeEventListener('abort', onAbort);
        await context?.close().catch(() => undefined);
        await browser?.close().catch(() => undefined);
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
}
