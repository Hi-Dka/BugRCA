import { type ZenTaoBugDetailData } from '../../zentao';

/**
 * Represents a deduplicated DingTalk Drive share link and optional access password extracted from a ZenTao bug.
 */
export interface DingTalkShareTarget {
    url: string;
    normalizedUrl: string;
    password?: string;
    source: 'steps' | 'comment';
}

const ANCHOR_DINGTALK_RE =
    /<a\b[^>]*\bhref=["'](https?:\/\/space\.dingtalk\.com\/s\/[^"'<>\s]+)["'][^>]*>[\s\S]*?<\/a>/gi;
const DINGTALK_URL_RE = /https?:\/\/space\.dingtalk\.com\/s\/[A-Za-z0-9_-]+/gi;
const PASSWORD_LABEL_RE =
    /(?:密码|提取码|访问码|access\s*code|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,16})/i;
const PASSWORD_LOOKAHEAD_CHARS = 80;

/**
 * Normalizes a DingTalk Drive share URL for deduplication by keeping only `origin + pathname` without trailing slashes.
 *
 * @param rawUrl - Raw DingTalk Drive share URL.
 * @returns Normalized URL key, or trimmed raw string if URL parsing fails.
 */
export function normalizeDingTalkShareUrl(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl.trim());
        const pathname = parsed.pathname.replace(/\/+$/, '');
        return `${parsed.origin.toLowerCase()}${pathname}`;
    } catch {
        return rawUrl.trim().replace(/\/+$/, '');
    }
}

/**
 * Converts a ZenTao HTML fragment into plain searchable text while preserving DingTalk Drive `<a href>` URLs once.
 *
 * @param html - Raw HTML content from `bug.steps` or `action.comment`.
 * @returns Normalized plain text suitable for URL and adjacent-password matching.
 */
function htmlToSearchableText(html: string): string {
    return html
        .replace(ANCHOR_DINGTALK_RE, ' $1 ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|tr)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/[ \t]+/g, ' ');
}

/**
 * Extracts DingTalk Drive share links and adjacent access passwords from a single HTML or plain-text snippet.
 *
 * @param html - Raw HTML or plain text from `bug.steps` or `action.comment`.
 * @param source - Origin label (`'steps'` or `'comment'`).
 * @returns Extracted targets in appearance order (before cross-field deduplication).
 */
function extractFromSnippet(html: string, source: 'steps' | 'comment'): DingTalkShareTarget[] {
    if (!html || !html.includes('space.dingtalk.com/s/')) {
        return [];
    }

    const text = htmlToSearchableText(html);
    const matches = [...text.matchAll(DINGTALK_URL_RE)];
    const targets: DingTalkShareTarget[] = [];

    for (let i = 0; i < matches.length; i += 1) {
        const match = matches[i]!;
        const url = match[0];
        const startAfter = (match.index ?? 0) + url.length;
        const nextMatchStart = matches[i + 1]?.index ?? text.length;
        const windowEnd = Math.min(text.length, nextMatchStart, startAfter + PASSWORD_LOOKAHEAD_CHARS);
        const trailingWindow = text.slice(startAfter, windowEnd);
        const pwdMatch = trailingWindow.match(PASSWORD_LABEL_RE);

        const target: DingTalkShareTarget = {
            url,
            normalizedUrl: normalizeDingTalkShareUrl(url),
            source,
        };
        if (pwdMatch?.[1]) {
            target.password = pwdMatch[1].trim();
        }
        targets.push(target);
    }

    return targets;
}

/**
 * Extracts and deduplicates DingTalk Drive share links and passwords from `detail.bug.steps` and `detail.actions[].comment`.
 * Explicitly skips `actions[].history` diffs and non-DingTalk URLs; when the same URL appears multiple times, keeps first-seen order and merges a non-empty password from later mentions if the earlier mention lacked one.
 *
 * @param detail - ZenTao bug detail payload.
 * @returns Deduplicated array of `DingTalkShareTarget` entries.
 */
export function extractDingTalkShareTargets(detail: ZenTaoBugDetailData): DingTalkShareTarget[] {
    const byKey = new Map<string, DingTalkShareTarget>();

    const record = (items: readonly DingTalkShareTarget[]): void => {
        for (const item of items) {
            const existing = byKey.get(item.normalizedUrl);
            if (!existing) {
                byKey.set(item.normalizedUrl, item);
            } else if (!existing.password && item.password) {
                existing.password = item.password;
            }
        }
    };

    record(extractFromSnippet(detail.bug.steps, 'steps'));
    for (const action of detail.actions) {
        record(extractFromSnippet(action.comment, 'comment'));
    }

    return [...byKey.values()];
}

/**
 * Creates a FIFO async serialization queue so concurrent DingTalk Drive downloads run one at a time and share persisted login state.
 *
 * @returns A runner function that serializes execution of submitted async tasks.
 */
export function createDingTalkDownloadQueue(): <T>(task: () => Promise<T>) => Promise<T> {
    let tail: Promise<void> = Promise.resolve();
    return async <T>(task: () => Promise<T>): Promise<T> => {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await task();
        } finally {
            release();
        }
    };
}
