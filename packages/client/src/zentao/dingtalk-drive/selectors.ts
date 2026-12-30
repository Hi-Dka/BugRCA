import { type Frame, type Locator, type Page } from 'playwright';
import { type DingTalkDriveSelectors } from './types';

export const DEFAULT_PASSWORD_INPUT_SELECTORS: readonly string[] = [
    'input.password',
    'input[type="password"]',
    'input[placeholder*="提取码"]',
    'input[placeholder*="密码"]',
];

export const DEFAULT_PASSWORD_SUBMIT_SELECTORS: readonly string[] = [
    'button[type="submit"]',
    'button:has-text("提取文件")',
    'button:has-text("确定")',
];

export const DEFAULT_DOWNLOAD_BUTTON_SELECTORS: readonly string[] = [
    'button:has-text("下载")',
    'button:has-text("Download")',
    'a:has-text("下载")',
    'button.btn.btn-primary',
];

export const DEFAULT_QR_CODE_SELECTORS: readonly string[] = [
    'canvas[class*="qr" i]',
    'img[class*="qr" i]',
    '[class*="qrcode" i] canvas',
    '[class*="qrcode" i] img',
];

export const DEFAULT_QR_MODAL_SELECTORS: readonly string[] = [
    'iframe[src*="dingtalk.com/login"]',
    'iframe[src*="qrconnect"]',
    '[class*="login-modal" i]',
];

/**
 * Resolves the effective selector lists by combining caller overrides with built-in DingTalk Drive defaults.
 *
 * @param overrides - Optional caller-supplied selector overrides.
 * @returns Fully populated selector groups for password, submit, download, QR code, and QR modal detection.
 */
export function resolveDingTalkSelectors(
    overrides?: DingTalkDriveSelectors,
): Required<DingTalkDriveSelectors> {
    return {
        passwordInput: overrides?.passwordInput ?? DEFAULT_PASSWORD_INPUT_SELECTORS,
        passwordSubmit: overrides?.passwordSubmit ?? DEFAULT_PASSWORD_SUBMIT_SELECTORS,
        downloadButton: overrides?.downloadButton ?? DEFAULT_DOWNLOAD_BUTTON_SELECTORS,
        qrCode: overrides?.qrCode ?? DEFAULT_QR_CODE_SELECTORS,
        qrModal: overrides?.qrModal ?? DEFAULT_QR_MODAL_SELECTORS,
    };
}

/**
 * Searches the page and optionally its child frames for the first currently visible element matching any selector.
 *
 * @param page - Playwright page to inspect.
 * @param selectors - Ordered list of Playwright selectors to probe.
 * @param includeFrames - Whether to also inspect child frames (such as DingTalk login iframes).
 * @returns The first visible `Locator`, or `undefined` if none is currently visible.
 */
export async function findVisibleLocator(
    page: Page,
    selectors: readonly string[],
    includeFrames = false,
): Promise<Locator | undefined> {
    const scopes: Array<Page | Frame> = includeFrames ? [page, ...page.frames()] : [page];
    const seenFrames = new Set<Page | Frame>();

    for (const scope of scopes) {
        if (seenFrames.has(scope)) {
            continue;
        }
        seenFrames.add(scope);

        for (const selector of selectors) {
            const candidate = scope.locator(selector).first();
            try {
                if (await candidate.isVisible()) {
                    return candidate;
                }
            } catch {
                // Detached frame or transient navigation; continue probing other selectors.
            }
        }
    }

    return undefined;
}

/**
 * Polls until a visible element matching any selector appears, or returns `undefined` once `timeoutMs` elapses.
 *
 * @param page - Playwright page to poll.
 * @param selectors - Ordered list of Playwright selectors to probe.
 * @param timeoutMs - Maximum wait time in milliseconds.
 * @param includeFrames - Whether to also inspect child frames.
 * @param signal - Optional abort signal to cancel polling early.
 * @returns The first visible `Locator`, or `undefined` on timeout or abort.
 */
export async function waitForVisibleLocator(
    page: Page,
    selectors: readonly string[],
    timeoutMs: number,
    includeFrames = false,
    signal?: AbortSignal,
): Promise<Locator | undefined> {
    const deadline = Date.now() + Math.max(0, timeoutMs);

    while (Date.now() <= deadline) {
        if (signal?.aborted) {
            return undefined;
        }
        const match = await findVisibleLocator(page, selectors, includeFrames);
        if (match) {
            return match;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            break;
        }
        await sleepWithAbort(Math.min(200, remaining), signal);
    }

    return undefined;
}

/**
 * Sleeps for `ms` milliseconds, resolving immediately if `signal` aborts.
 *
 * @param ms - Sleep duration in milliseconds.
 * @param signal - Optional abort signal.
 */
export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) {
        return;
    }
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
