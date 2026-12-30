import path from 'node:path';
import { ArchiveError, detectArchiveFormat } from '../../archive';
import { type ZenTaoBugDetailData, type ZenTaoBugFile } from '../../zentao';

const MEDIA_EXTENSIONS = new Set([
    'png',
    'jpg',
    'jpeg',
    'gif',
    'webp',
    'bmp',
    'svg',
    'ico',
    'mp4',
    'mov',
    'avi',
    'mkv',
    'webm',
    'flv',
    'm4v',
]);

/**
 * Collects all unique ZenTao attachment files referenced on the bug itself and across its action history, deduplicated by `file.id`.
 *
 * @param detail - ZenTao bug detail payload containing `bug.files` and `actions`.
 * @returns Array of unique `ZenTaoBugFile` entries in first-seen order.
 */
export function collectUniqueBugFiles(detail: ZenTaoBugDetailData): ZenTaoBugFile[] {
    const byId = new Map<number, ZenTaoBugFile>();
    for (const file of Object.values(detail.bug.files)) {
        if (!byId.has(file.id)) {
            byId.set(file.id, file);
        }
    }
    for (const action of detail.actions) {
        for (const file of Object.values(action.files)) {
            if (!byId.has(file.id)) {
                byId.set(file.id, file);
            }
        }
    }
    return [...byId.values()];
}

/**
 * Builds a sanitized local filename prefixed with `<file.id>-` for a ZenTao bug attachment.
 * Prefers `file.name` when it carries a compound `tar.*` archive extension that `file.title` lacks, strips path separators and control characters, and appends `file.extension` if missing.
 *
 * @param file - ZenTao bug attachment metadata.
 * @returns Safe local filename string prefixed with the file ID.
 */
export function buildSafeAttachmentFilename(file: ZenTaoBugFile): string {
    const titleTrimmed = file.title.trim();
    const nameTrimmed = file.name.trim();
    const titleArchiveFmt = titleTrimmed ? detectArchiveFormat(titleTrimmed) : undefined;
    const nameArchiveFmt = nameTrimmed ? detectArchiveFormat(nameTrimmed) : undefined;

    let rawName = titleTrimmed || nameTrimmed || `file-${file.id}`;
    if (
        titleTrimmed &&
        nameArchiveFmt &&
        titleArchiveFmt !== nameArchiveFmt &&
        nameArchiveFmt.startsWith('tar.')
    ) {
        rawName = nameTrimmed;
    }

    const cleaned = rawName
        .replace(/[\\/]/g, '_')
        .replace(/[\0\r\n]/g, '')
        .replace(/^\.+/, '')
        .trim();
    const base = cleaned.length > 0 ? cleaned : `file-${file.id}`;
    const ext = file.extension.trim().replace(/^\.+/, '').replace(/[\\/\0\r\n]/g, '');
    const hasExt = ext.length > 0 && base.toLowerCase().endsWith(`.${ext.toLowerCase()}`);
    const withExt = hasExt || ext.length === 0 ? base : `${base}.${ext}`;
    return `${file.id}-${withExt}`;
}

/**
 * Selects the download URL for a ZenTao attachment, preferring a non-empty `webPath` over `url`.
 *
 * @param file - ZenTao bug attachment metadata.
 * @returns Download URL or path string to fetch the attachment from.
 */
export function selectAttachmentDownloadUrl(file: ZenTaoBugFile): string {
    const webPath = file.webPath?.trim();
    if (webPath && webPath.length > 0) {
        return webPath;
    }
    return file.url;
}

/**
 * Checks whether a filename carries a known image or video extension.
 *
 * @param fileName - Filename or path whose extension should be checked.
 * @returns `true` if the extension belongs to `MEDIA_EXTENSIONS`; otherwise `false`.
 */
export function isMediaFilename(fileName: string): boolean {
    const ext = path.extname(fileName).replace(/^\./, '').toLowerCase();
    return MEDIA_EXTENSIONS.has(ext);
}

/**
 * Classifies a bug attachment as `'media'` or `'log'` by checking the filename extension and `file.extension` against known image and video extensions.
 *
 * @param file - ZenTao bug attachment metadata.
 * @param fileName - Local filename derived for the attachment.
 * @returns `'media'` for image/video extensions; otherwise `'log'`.
 */
export function classifyAttachmentCategory(file: ZenTaoBugFile, fileName: string): 'media' | 'log' {
    const fromFilename = path.extname(fileName).replace(/^\./, '').toLowerCase();
    const fromField = file.extension.trim().replace(/^\./, '').toLowerCase();
    if (MEDIA_EXTENSIONS.has(fromFilename) || MEDIA_EXTENSIONS.has(fromField)) {
        return 'media';
    }
    return 'log';
}

/**
 * Determines whether an error or abort signal indicates that a BugLog operation was cancelled.
 *
 * @param err - Caught error value to inspect.
 * @param signal - Optional `AbortSignal` associated with the operation.
 * @returns `true` if `signal` is aborted, `err` is an aborted `ArchiveError`, or `err` is an abort `Error`; otherwise `false`.
 */
export function isCancellationError(err: unknown, signal: AbortSignal | undefined): boolean {
    if (signal?.aborted) {
        return true;
    }
    if (err instanceof ArchiveError && err.kind === 'aborted') {
        return true;
    }
    if (err instanceof Error) {
        return err.name === 'AbortError' || err.message === 'Request aborted';
    }
    return false;
}

/**
 * Formats an unknown error value into a human-readable message string.
 *
 * @param err - Caught error value.
 * @returns `err.message` for `Error` instances, or `String(err)` otherwise.
 */
export function formatErrorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * Maps over `items` with bounded concurrency using a fixed pool of async workers, preserving input order in the returned array.
 * Throws an aborted `ArchiveError` before starting any new item if `signal` is aborted.
 *
 * @param items - Input items to process.
 * @param concurrency - Maximum number of concurrent worker invocations (clamped to at least 1).
 * @param signal - Optional `AbortSignal` checked before each item is dispatched.
 * @param worker - Async callback invoked for each item and its index.
 * @returns Promise resolving to an array of worker results aligned with `items`.
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    signal: AbortSignal | undefined,
    worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    if (items.length === 0) {
        return [];
    }
    const results = new Array<R>(items.length);
    const workerCount = Math.min(Math.max(1, concurrency), items.length);
    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
        while (true) {
            if (signal?.aborted) {
                throw ArchiveError.aborted('BugLog operation aborted');
            }
            const currentIndex = nextIndex;
            nextIndex += 1;
            if (currentIndex >= items.length) {
                return;
            }
            results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
        }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return results;
}
