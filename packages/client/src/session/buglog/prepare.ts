import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { logger } from '@bugrca/shared';
import {
    ArchiveError,
    type ConsolidatedLogcatSummary,
    consolidateLogcatDirectories,
    detectArchiveFormat,
    stripArchiveExtension,
} from '../../archive';
import { type BugId, type DownloadDingTalkFileOptions } from '../../zentao';
import { type InlineImageOutcome, collectInlineImageTargets } from '../htmlToMarkdown';
import {
    buildSafeAttachmentFilename,
    classifyAttachmentCategory,
    collectUniqueBugFiles,
    formatErrorMessage,
    isCancellationError,
    isMediaFilename,
    mapWithConcurrency,
    selectAttachmentDownloadUrl,
} from './attachments';
import { extractDingTalkShareTargets } from './dingtalkLinks';
import { formatBugLogTimestamp, formatBugMarkdown } from './markdown';
import { scanPriorBugLogContext } from './priorContext';
import {
    allocateUniqueFilePath,
    extractArchiveRecursively,
    relocateExtractedMedia,
} from './recursiveExtract';
import {
    type AttachmentOutcome,
    type BugLogDingTalkQrResolver,
    type BugLogExtractedArchive,
    type BugLogInlineImage,
    type BugLogMaterializationResult,
    type PrepareBugLogOptions,
} from './types';

const log = logger.tag('bugLog');

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 300_000;
const DEFAULT_DOWNLOAD_CONCURRENCY = 3;

/**
 * Allocates a unique timestamped directory under `<worktreePath>/BugLog/<bugId>/`, appending `-2`..`-1000` on `EEXIST` collisions.
 * Throws if 1000 consecutive suffixes already exist or if directory creation fails with another error.
 *
 * @param worktreePath - Workspace or worktree root path.
 * @param bugId - Target ZenTao bug ID.
 * @param now - Timestamp used to generate the base directory name.
 * @returns Absolute path of the newly created BugLog directory.
 */
async function createUniqueBugLogDir(
    worktreePath: string,
    bugId: BugId,
    now: Date,
): Promise<string> {
    const bugRootDir = path.join(worktreePath, 'BugLog', String(bugId));
    await mkdir(bugRootDir, { recursive: true });

    const baseStamp = formatBugLogTimestamp(now);
    for (let suffix = 1; suffix <= 1000; suffix++) {
        const dirName = suffix === 1 ? baseStamp : `${baseStamp}-${suffix}`;
        const candidate = path.join(bugRootDir, dirName);
        try {
            await mkdir(candidate);
            return candidate;
        } catch (err) {
            const errno = (err as { code?: unknown } | null)?.code;
            if (errno === 'EEXIST') {
                continue;
            }
            throw err;
        }
    }

    throw new Error(`Failed to allocate unique BugLog directory under ${bugRootDir}`);
}

/**
 * Materializes a new timestamped BugLog directory by scanning prior runs, downloading inline images and attachments concurrently, extracting log archives, consolidating logcat directories, and writing `bug.json` and `bug.md`.
 * Non-cancellation download, extraction, and logcat errors are recorded as warnings rather than aborting preparation.
 *
 * @param options - Preparation options including workspace path, bug ID, ZenTao detail, client, timeouts, and optional `AbortSignal`.
 * @returns A `BugLogMaterializationResult` describing created paths, downloaded files, extracted archives, warnings, and optional prior context.
 */
export async function prepareBugLogDirectory(
    options: PrepareBugLogOptions,
): Promise<BugLogMaterializationResult> {
    if (options.signal?.aborted) {
        throw ArchiveError.aborted('BugLog preparation aborted');
    }

    const now = options.now ?? new Date();
    const downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    const extractTimeoutMs = options.extractTimeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;

    const bugLogDir = await createUniqueBugLogDir(options.worktreePath, options.bugId, now);
    const priorContext = await scanPriorBugLogContext(
        options.worktreePath,
        options.bugId,
        bugLogDir,
        options.detail,
    );
    const mediaDir = path.join(bugLogDir, 'media');
    const logDir = path.join(bugLogDir, 'log');
    const extractedRootDir = path.join(logDir, 'extracted');

    await mkdir(mediaDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const warnings: string[] = [];
    const downloadedFiles: string[] = [];
    const downloadedImages: BugLogInlineImage[] = [];
    const extractedArchives: BugLogExtractedArchive[] = [];

    const imageTargets = collectInlineImageTargets(options.detail);
    const imageOutcomes = new Map<string, InlineImageOutcome>();

    const imageResults = await mapWithConcurrency(
        imageTargets,
        DEFAULT_DOWNLOAD_CONCURRENCY,
        options.signal,
        async (target) => {
            const destPath = path.join(mediaDir, target.fileName);
            try {
                await options.zentao.downloadFile(target.downloadUrl, destPath, {
                    timeoutMs: downloadTimeoutMs,
                    ...(options.signal !== undefined && { signal: options.signal }),
                });
                return { target, ok: true as const, destPath };
            } catch (err) {
                if (isCancellationError(err, options.signal)) {
                    throw err;
                }
                return { target, ok: false as const, error: formatErrorMessage(err) };
            }
        },
    );

    for (const res of imageResults) {
        if (res.ok) {
            imageOutcomes.set(res.target.fileName.toLowerCase(), {
                target: res.target,
                localPath: res.destPath,
            });
            downloadedImages.push({
                downloadUrl: res.target.downloadUrl,
                localPath: res.destPath,
                fileName: res.target.fileName,
                alt: res.target.altLabel,
            });
        } else {
            log.warn(`Inline image download failed for ${res.target.downloadUrl}: ${res.error}`);
            warnings.push(
                `Inline image \`${res.target.fileName}\` download failed (${res.target.downloadUrl}): ${res.error}`,
            );
            imageOutcomes.set(res.target.fileName.toLowerCase(), {
                target: res.target,
                error: res.error,
            });
        }
    }

    const files = collectUniqueBugFiles(options.detail);
    const attachmentResults = await mapWithConcurrency(
        files,
        DEFAULT_DOWNLOAD_CONCURRENCY,
        options.signal,
        async (file) => {
            const filename = buildSafeAttachmentFilename(file);
            const category = classifyAttachmentCategory(file, filename);
            const targetDir = category === 'media' ? mediaDir : logDir;
            const destPath = path.join(targetDir, filename);
            const downloadUrl = selectAttachmentDownloadUrl(file);
            const itemWarnings: string[] = [];

            const outcome: AttachmentOutcome = {
                file,
                category,
                downloadUrl,
            };

            try {
                await options.zentao.downloadFile(downloadUrl, destPath, {
                    timeoutMs: downloadTimeoutMs,
                    ...(options.signal !== undefined && { signal: options.signal }),
                });
                outcome.localPath = destPath;
            } catch (err) {
                if (isCancellationError(err, options.signal)) {
                    throw err;
                }
                const msg = formatErrorMessage(err);
                log.warn(`Attachment download failed for file ${file.id} (${downloadUrl}): ${msg}`);
                itemWarnings.push(
                    `Attachment #${file.id} \`${filename}\` download failed (${downloadUrl}): ${msg}`,
                );
                outcome.downloadError = msg;
                return { outcome, itemWarnings };
            }

            if (category === 'log' && detectArchiveFormat(filename) !== undefined) {
                const archiveDirName = stripArchiveExtension(filename);
                try {
                    const extracted = await extractArchiveRecursively(destPath, extractedRootDir, {
                        timeoutMs: extractTimeoutMs,
                        warnings: itemWarnings,
                        ...(options.signal !== undefined && { signal: options.signal }),
                    });
                    if (extracted) {
                        let logcatDirs: ConsolidatedLogcatSummary[] = [];
                        try {
                            logcatDirs = await consolidateLogcatDirectories(extracted.extractedDir, {
                                timeoutMs: extractTimeoutMs,
                                ...(options.signal !== undefined && { signal: options.signal }),
                            });
                        } catch (logcatErr) {
                            if (isCancellationError(logcatErr, options.signal)) {
                                throw logcatErr;
                            }
                            const lMsg = formatErrorMessage(logcatErr);
                            log.warn(
                                `Logcat consolidation failed inside ${extracted.extractedDir}: ${lMsg}`,
                            );
                            itemWarnings.push(
                                `Logcat consolidation warning in \`${archiveDirName}\`: ${lMsg}`,
                            );
                        }

                        outcome.extracted = {
                            fileId: file.id,
                            archivePath: destPath,
                            extractedDir: extracted.extractedDir,
                            logcatDirs,
                        };
                    }
                } catch (extractErr) {
                    if (isCancellationError(extractErr, options.signal)) {
                        throw extractErr;
                    }
                    const eMsg = formatErrorMessage(extractErr);
                    log.warn(`Archive extraction failed for ${destPath}: ${eMsg}`);
                    itemWarnings.push(
                        `Archive #${file.id} \`${filename}\` extraction failed: ${eMsg}`,
                    );
                    outcome.extractError = eMsg;
                }
            }

            return { outcome, itemWarnings };
        },
    );

    const attachmentOutcomes: AttachmentOutcome[] = [];
    for (const res of attachmentResults) {
        attachmentOutcomes.push(res.outcome);
        warnings.push(...res.itemWarnings);
        if (res.outcome.localPath) downloadedFiles.push(res.outcome.localPath);
        if (res.outcome.extracted) extractedArchives.push(res.outcome.extracted);
    }

    // Download deduplicated DingTalk Drive links from steps & action comments (serialized for QR/storageState reuse).
    const dingtalkTargets = extractDingTalkShareTargets(options.detail);
    if (dingtalkTargets.length > 0 && typeof options.zentao.downloadDingTalkFile === 'function') {
        const downloadDingTalk = options.zentao.downloadDingTalkFile.bind(options.zentao);
        const runSerialized =
            options.dingtalkDownloadQueue ?? (async <T>(task: () => Promise<T>): Promise<T> => task());

        for (let idx = 0; idx < dingtalkTargets.length; idx += 1) {
            const target = dingtalkTargets[idx]!;
            if (options.signal?.aborted) {
                throw ArchiveError.aborted('BugLog DingTalk download aborted');
            }

            let resolveQrCard: BugLogDingTalkQrResolver | undefined;
            try {
                const qrSavePath = path.join(bugLogDir, `dingtalk-qr-${idx + 1}.png`);
                const dlOptions: DownloadDingTalkFileOptions = {
                    url: target.url,
                    destDir: logDir,
                    qrCodeSavePath: qrSavePath,
                    downloadTimeoutMs,
                };
                if (target.password !== undefined) {
                    dlOptions.password = target.password;
                }
                if (options.dingtalkStorageStatePath !== undefined) {
                    dlOptions.storageStatePath = options.dingtalkStorageStatePath;
                }
                if (options.signal !== undefined) {
                    dlOptions.signal = options.signal;
                }
                if (options.onDingTalkQrCode !== undefined) {
                    const qrCallback = options.onDingTalkQrCode;
                    dlOptions.onQrCode = async (event) => {
                        const maybeResolver = await qrCallback({
                            bugId: options.bugId,
                            url: target.url,
                            event,
                        });
                        if (typeof maybeResolver === 'function') {
                            resolveQrCard = maybeResolver;
                        }
                    };
                    dlOptions.onQrVerified = async () => {
                        if (!resolveQrCard) {
                            return;
                        }
                        await Promise.resolve(resolveQrCard({ status: 'verified' })).catch(
                            (patchErr: unknown) => {
                                log.warn(
                                    `Failed updating DingTalk QR card right after scan for bug #${options.bugId}: ${formatErrorMessage(patchErr)}`,
                                );
                            },
                        );
                    };
                }

                const dlResult = await runSerialized(() => downloadDingTalk(dlOptions));
                if (resolveQrCard) {
                    const resolver = resolveQrCard;
                    resolveQrCard = undefined;
                    await Promise.resolve(
                        resolver({
                            status: 'verified',
                            filename: dlResult.suggestedFilename || path.basename(dlResult.path),
                        }),
                    ).catch((patchErr: unknown) => {
                        log.warn(
                            `Failed updating DingTalk QR card to verified for bug #${options.bugId}: ${formatErrorMessage(patchErr)}`,
                        );
                    });
                }
                let localPath = dlResult.path;

                if (isMediaFilename(localPath)) {
                    const mediaDest = await allocateUniqueFilePath(mediaDir, path.basename(localPath));
                    await rename(localPath, mediaDest);
                    localPath = mediaDest;
                    downloadedFiles.push(localPath);
                    continue;
                }

                downloadedFiles.push(localPath);

                if (detectArchiveFormat(localPath) !== undefined) {
                    try {
                        const extracted = await extractArchiveRecursively(localPath, extractedRootDir, {
                            timeoutMs: extractTimeoutMs,
                            warnings,
                            ...(options.signal !== undefined && { signal: options.signal }),
                        });
                        if (extracted) {
                            let logcatDirs: ConsolidatedLogcatSummary[] = [];
                            try {
                                logcatDirs = await consolidateLogcatDirectories(
                                    extracted.extractedDir,
                                    {
                                        timeoutMs: extractTimeoutMs,
                                        ...(options.signal !== undefined && {
                                            signal: options.signal,
                                        }),
                                    },
                                );
                            } catch (logcatErr) {
                                if (isCancellationError(logcatErr, options.signal)) {
                                    throw logcatErr;
                                }
                                warnings.push(
                                    `Logcat consolidation warning in DingTalk archive \`${path.basename(localPath)}\`: ${formatErrorMessage(logcatErr)}`,
                                );
                            }
                            extractedArchives.push({
                                fileId: -(idx + 1),
                                archivePath: localPath,
                                extractedDir: extracted.extractedDir,
                                logcatDirs,
                            });
                        }
                    } catch (extractErr) {
                        if (isCancellationError(extractErr, options.signal)) {
                            throw extractErr;
                        }
                        warnings.push(
                            `DingTalk archive \`${path.basename(localPath)}\` extraction failed: ${formatErrorMessage(extractErr)}`,
                        );
                    }
                }
            } catch (err) {
                if (isCancellationError(err, options.signal)) {
                    if (resolveQrCard) {
                        await Promise.resolve(resolveQrCard({ status: 'aborted' })).catch(
                            () => undefined,
                        );
                    }
                    throw err;
                }
                const errMsg = formatErrorMessage(err);
                if (resolveQrCard) {
                    await Promise.resolve(
                        resolveQrCard({ status: 'failed', errorMessage: errMsg }),
                    ).catch(() => undefined);
                }
                log.warn(`DingTalk Drive download failed (${target.url}): ${errMsg}`);
                warnings.push(`DingTalk Drive download failed (${target.url}): ${errMsg}`);
            }
        }
    }

    // Move any images/videos discovered inside extracted archives into media/.
    const movedMedia = await relocateExtractedMedia(extractedRootDir, mediaDir, options.signal);
    downloadedFiles.push(...movedMedia);

    const detailJsonPath = path.join(bugLogDir, 'bug.json');
    const summaryMarkdownPath = path.join(bugLogDir, 'bug.md');

    await writeFile(detailJsonPath, `${JSON.stringify(options.detail, null, 2)}\n`, 'utf8');
    await writeFile(
        summaryMarkdownPath,
        formatBugMarkdown({
            bugLogDir,
            detail: options.detail,
            imageOutcomes,
            attachmentOutcomes,
            warnings,
        }),
        'utf8',
    );

    const result: BugLogMaterializationResult = {
        bugLogDir,
        detailJsonPath,
        summaryMarkdownPath,
        mediaDir,
        logDir,
        extractedDir: extractedRootDir,
        downloadedFiles,
        downloadedImages,
        extractedArchives,
        warnings,
    };
    if (priorContext !== undefined) result.priorContext = priorContext;
    return result;
}
