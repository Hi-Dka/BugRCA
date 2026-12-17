import { createHash, randomUUID } from 'node:crypto';
import {
    appendFile,
    lstat,
    mkdir,
    readFile,
    readlink,
    realpath,
    rm,
    symlink,
    writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
    ArchiveError,
    type ConsolidatedLogcatSummary,
    consolidateLogcatDirectories,
    detectArchiveFormat,
    extractArchive,
    logger,
    stripArchiveExtension,
} from '../utils';
import { type BugId, type ZenTaoBugDetailData, type ZenTaoBugFile } from '../zentao';
import { normalizeRcaReportMarkdown } from './reportFormat';
import { type SessionZenTaoClient } from './types/SessionTypes';

const log = logger.tag('bugLog');

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 300_000;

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

const FILE_READ_ALT_REGEX = /^\/?(file-read-\d+\.[a-z0-9]+)$/i;
const IMG_TAG_REGEX = /<img\b([^>]*)\/?>(?:<\/img>)?/gi;
const ATTR_REGEX = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

export interface PrepareBugLogOptions {
    worktreePath: string;
    bugId: BugId;
    detail: ZenTaoBugDetailData;
    zentao: SessionZenTaoClient;
    now?: Date | undefined;
    signal?: AbortSignal | undefined;
    downloadTimeoutMs?: number | undefined;
    extractTimeoutMs?: number | undefined;
}

export interface BugLogInlineImage {
    downloadUrl: string;
    localPath: string;
    fileName: string;
    alt: string;
}

export interface BugLogExtractedArchive {
    fileId: number;
    archivePath: string;
    extractedDir: string;
    logcatDirs: ConsolidatedLogcatSummary[];
}

export interface BugLogMaterializationResult {
    bugLogDir: string;
    detailJsonPath: string;
    summaryMarkdownPath: string;
    mediaDir: string;
    logDir: string;
    extractedDir: string;
    downloadedFiles: string[];
    downloadedImages: BugLogInlineImage[];
    extractedArchives: BugLogExtractedArchive[];
    warnings: string[];
}

interface AttachmentOutcome {
    file: ZenTaoBugFile;
    category: 'media' | 'log';
    downloadUrl: string;
    localPath?: string;
    downloadError?: string;
    extracted?: BugLogExtractedArchive;
    extractError?: string;
}

interface InlineImageTarget {
    downloadUrl: string;
    fileName: string;
    altLabel: string;
}

interface InlineImageOutcome {
    target: InlineImageTarget;
    localPath?: string;
    error?: string;
}

function pad2(value: number): string {
    return String(value).padStart(2, '0');
}

/**
 * Formats a `Date` as `YYYYMMDD-HHmmss` (filesystem-safe, no colons).
 */
export function formatBugLogTimestamp(date: Date): string {
    return (
        `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
        `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
    );
}

/**
 * Collects unique {@link ZenTaoBugFile} attachments across `bug.files` and `actions[].files`,
 * preserving encounter order and deduplicating by `file.id`.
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
 * Builds a collision-free, path-traversal-safe filename prefixed by `<fileId>-`.
 * Preserves compound archive suffixes (such as `.tar.zst`) from `file.name` when `file.title`
 * omits them.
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
 * Selects the preferred download path for a ZenTao attachment: `webPath` when non-empty,
 * otherwise `url`.
 */
export function selectAttachmentDownloadUrl(file: ZenTaoBugFile): string {
    const webPath = file.webPath?.trim();
    if (webPath && webPath.length > 0) {
        return webPath;
    }
    return file.url;
}

function classifyAttachmentCategory(file: ZenTaoBugFile, fileName: string): 'media' | 'log' {
    const fromFilename = path.extname(fileName).replace(/^\./, '').toLowerCase();
    const fromField = file.extension.trim().replace(/^\./, '').toLowerCase();
    if (MEDIA_EXTENSIONS.has(fromFilename) || MEDIA_EXTENSIONS.has(fromField)) {
        return 'media';
    }
    return 'log';
}

function decodeHtmlEntities(input: string): string {
    return input
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_match, dec: string) => {
            const code = Number(dec);
            return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
        })
        .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
            const code = Number.parseInt(hex, 16);
            return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
        });
}

function parseImgAttributes(attrChunk: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    ATTR_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ATTR_REGEX.exec(attrChunk)) !== null) {
        const key = match[1]?.toLowerCase();
        const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
        if (key) {
            attrs[key] = decodeHtmlEntities(rawVal).trim();
        }
    }
    return attrs;
}

function sanitizeImageFilename(rawName: string): string {
    const cleaned = path
        .basename(rawName)
        .replace(/[\\/\0\r\n]/g, '_')
        .replace(/^\.+/, '')
        .trim();
    return cleaned.length > 0 ? cleaned : 'image.png';
}

function resolveInlineImageTarget(attrs: Record<string, string>): InlineImageTarget | undefined {
    const alt = attrs['alt'] ?? '';
    const src = attrs['src'] ?? '';

    const altMatch = FILE_READ_ALT_REGEX.exec(alt);
    if (altMatch?.[1]) {
        const fileName = sanitizeImageFilename(altMatch[1]);
        return {
            downloadUrl: `/${fileName}`,
            fileName,
            altLabel: fileName,
        };
    }

    if (src.length > 0) {
        try {
            const parsed = new URL(src, 'http://zentao.local');
            const fParam = parsed.searchParams.get('f');
            const fileIdParam = parsed.searchParams.get('fileID');
            const extParam = parsed.searchParams.get('t') ?? 'png';
            if (fParam === 'read' && fileIdParam && /^\d+$/.test(fileIdParam)) {
                const safeExt = extParam.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
                const fileName = `file-read-${fileIdParam}.${safeExt}`;
                return {
                    downloadUrl: `/${fileName}`,
                    fileName,
                    altLabel: alt || fileName,
                };
            }

            const baseFromPath = path.basename(parsed.pathname);
            if (baseFromPath && baseFromPath !== '/' && /\.[a-z0-9]{2,5}$/i.test(baseFromPath)) {
                const fileName = sanitizeImageFilename(baseFromPath);
                return {
                    downloadUrl: src,
                    fileName,
                    altLabel: alt || fileName,
                };
            }
        } catch {
            // Fall through to hash-based filename below.
        }

        const digest = createHash('sha1').update(src).digest('hex').slice(0, 12);
        const fileName = `inline-${digest}.png`;
        return {
            downloadUrl: src,
            fileName,
            altLabel: alt || fileName,
        };
    }

    return undefined;
}

/**
 * Extracts deduplicated inline `<img>` targets across all HTML fields in a bug detail payload.
 */
export function collectInlineImageTargets(detail: ZenTaoBugDetailData): InlineImageTarget[] {
    const htmlSources: string[] = [detail.bug.steps];
    if (detail.bug.Bugreason) htmlSources.push(detail.bug.Bugreason);
    if (detail.bug.Bugcounterplan) htmlSources.push(detail.bug.Bugcounterplan);
    if (detail.bug.Selftestresults) htmlSources.push(detail.bug.Selftestresults);
    for (const action of detail.actions) {
        if (action.comment) {
            htmlSources.push(action.comment);
        }
    }

    const byFileName = new Map<string, InlineImageTarget>();
    for (const html of htmlSources) {
        IMG_TAG_REGEX.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = IMG_TAG_REGEX.exec(html)) !== null) {
            const attrs = parseImgAttributes(match[1] ?? '');
            const resolved = resolveInlineImageTarget(attrs);
            if (!resolved) {
                continue;
            }
            const key = resolved.fileName.toLowerCase();
            if (!byFileName.has(key)) {
                byFileName.set(key, resolved);
            }
        }
    }

    return [...byFileName.values()];
}

function stripTagsToPlain(input: string): string {
    return decodeHtmlEntities(input.replace(/<[^>]+>/g, '')).trim();
}

/**
 * Converts ZenTao HTML fragments into clean Markdown, rewriting `<img>` tags to local
 * `./media/<fileName>` references (or failure annotations when an image failed to download).
 */
export function htmlToMarkdown(
    html: string,
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>,
): string {
    if (!html || html.trim().length === 0) {
        return '';
    }

    let text = html.replace(/\r\n/g, '\n');
    const codePlaceholders: string[] = [];
    const placeholderToken = `BUGRCA_CODE_${randomUUID()}`;
    const stashCode = (value: string): string => {
        const index = codePlaceholders.push(value) - 1;
        return `${placeholderToken}_${index}_END`;
    };

    text = text.replace(IMG_TAG_REGEX, (_full, attrChunk: string) => {
        const attrs = parseImgAttributes(attrChunk);
        const resolved = resolveInlineImageTarget(attrs);
        if (!resolved) {
            return '';
        }
        const outcome = imageOutcomes.get(resolved.fileName.toLowerCase());
        if (outcome?.localPath) {
            return `![${resolved.altLabel}](./media/${resolved.fileName})`;
        }
        if (outcome?.error) {
            return `[image: ${resolved.fileName} (download failed: ${outcome.error})]`;
        }
        return `![${resolved.altLabel}](./media/${resolved.fileName})`;
    });

    text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_full, inner: string) => {
        const body = stripTagsToPlain(inner.replace(/<br\s*\/?>/gi, '\n'));
        return body ? stashCode(`\n\n\`\`\`\n${body}\n\`\`\`\n\n`) : '\n';
    });

    text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_full, inner: string) => {
        const body = stripTagsToPlain(inner);
        return body ? stashCode(`\`${body}\``) : '';
    });

    text = text.replace(
        /<a\b[^>]*href=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>([\s\S]*?)<\/a>/gi,
        (_full, dHref: string | undefined, sHref: string | undefined, uHref: string | undefined, labelHtml: string) => {
            const href = decodeHtmlEntities(dHref ?? sHref ?? uHref ?? '').trim();
            const label = stripTagsToPlain(labelHtml);
            if (!href) {
                return label;
            }
            if (!label || label === href) {
                return href;
            }
            return `[${label}](${href})`;
        },
    );

    text = text.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_full, inner: string) => {
        const body = inner.trim();
        return body ? `**${body}**` : '';
    });

    text = text.replace(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi, (_full, inner: string) => {
        const body = stripTagsToPlain(inner);
        return body ? `\n\n**${body}**\n\n` : '\n';
    });

    text = text.replace(/<li\b[^>]*>/gi, '\n- ');
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/(?:p|div|li|tr|blockquote|ul|ol)>/gi, '\n');
    text = text.replace(/<(?:p|div|tr|blockquote|ul|ol)\b[^>]*>/gi, '');
    text = text.replace(/<[^>]+>/g, '');

    text = decodeHtmlEntities(text);
    const placeholderRegex = new RegExp(`${placeholderToken}_(\\d+)_END`, 'g');
    text = text.replace(placeholderRegex, (_full, idx: string) => {
        return codePlaceholders[Number(idx)] ?? '';
    });
    text = text
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/g, '').replace(/^[ \t]+(?=\S)/g, ''))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return text;
}

function isCancellationError(err: unknown, signal: AbortSignal | undefined): boolean {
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

function formatErrorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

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

function formatReadableTimestampToken(token: string): string {
    return (
        `${token.slice(0, 4)}-${token.slice(4, 6)}-${token.slice(6, 8)} ` +
        `${token.slice(9, 11)}:${token.slice(11, 13)}:${token.slice(13, 15)}`
    );
}

function formatLogcatSummaryLine(bugLogDir: string, summary: ConsolidatedLogcatSummary): string {
    const relTmp = `./${path.relative(bugLogDir, summary.tmpDir).replace(/\\/g, '/')}/`;
    const parts: string[] = [`${summary.fileCount} files`];

    if (summary.timestamps.wallClockStart && summary.timestamps.wallClockEnd) {
        parts.push(
            `time span ${formatReadableTimestampToken(summary.timestamps.wallClockStart)} ~ ${formatReadableTimestampToken(summary.timestamps.wallClockEnd)}`,
        );
    }
    if (summary.timestamps.unsyncedFileCount > 0) {
        parts.push(`${summary.timestamps.unsyncedFileCount} pre-sync (<2000) files`);
    }
    if (summary.renamedCollisions > 0) {
        parts.push(`${summary.renamedCollisions} collision-renamed (-2/-3)`);
    }

    return `  - Logcat \`tmp/\`: \`${relTmp}\` (${parts.join(', ')})`;
}

function formatHistoryValue(
    raw: string,
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>,
): string {
    if (!raw) {
        return '';
    }
    const cleaned = /<[^>]+>/.test(raw)
        ? htmlToMarkdown(raw, imageOutcomes).replace(/\n+/g, ' ')
        : raw.trim();
    return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

function formatBugMarkdown(params: {
    bugLogDir: string;
    detail: ZenTaoBugDetailData;
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>;
    attachmentOutcomes: readonly AttachmentOutcome[];
    warnings: readonly string[];
}): string {
    const { bugLogDir, detail, imageOutcomes, attachmentOutcomes, warnings } = params;
    const { bug, actions } = detail;
    const lines: string[] = [`# Bug #${bug.id}: ${bug.title}`, ''];

    // Summary metadata
    lines.push(
        `- Status: ${bug.status}${bug.subStatus ? ` (${bug.subStatus})` : ''}`,
        ...(bug.product !== undefined ? [`- Product ID: ${bug.product}`] : []),
        ...(bug.projectName ? [`- Project: ${bug.projectName}`] : []),
        ...(bug.type ? [`- Type: ${bug.type}`] : []),
        ...(bug.severity !== undefined ? [`- Severity: ${bug.severity}`] : []),
        ...(bug.pri !== undefined ? [`- Priority: ${bug.pri}`] : []),
        `- Assigned To: ${bug.assignedTo ?? 'N/A'}`,
        `- Opened By: ${bug.openedBy ?? 'N/A'}`,
        `- Opened Date: ${bug.openedDate ?? 'N/A'}`,
        ...(bug.openedBuild ? [`- Opened Build: ${bug.openedBuild}`] : []),
        ...(bug.activatedCount !== undefined && bug.activatedCount > 0
            ? [
                  `- Activated Count: ${bug.activatedCount}${bug.activatedDate ? ` (last: ${bug.activatedDate})` : ''}`,
              ]
            : []),
        ...(bug.resolution
            ? [
                  `- Resolution: ${bug.resolution}${bug.resolvedBy ? ` by ${bug.resolvedBy}` : ''}${bug.resolvedDate ? ` at ${bug.resolvedDate}` : ''}${bug.resolvedBuild ? ` (build: ${bug.resolvedBuild})` : ''}`,
              ]
            : []),
        ...(bug.closedBy || bug.closedDate
            ? [
                  `- Closed: ${bug.closedBy ?? 'N/A'}${bug.closedDate ? ` at ${bug.closedDate}` : ''}`,
              ]
            : []),
        '',
    );

    if (warnings.length > 0) {
        lines.push('## Warnings', '');
        for (const warning of warnings) {
            lines.push(`- ${warning}`);
        }
        lines.push('');
    }

    const renderedSteps = htmlToMarkdown(bug.steps, imageOutcomes);
    lines.push('## Steps', '', renderedSteps || '(empty)', '');

    const reasonMd = bug.Bugreason ? htmlToMarkdown(bug.Bugreason, imageOutcomes) : '';
    const counterplanMd = bug.Bugcounterplan
        ? htmlToMarkdown(bug.Bugcounterplan, imageOutcomes)
        : '';
    const selfTestMd = bug.Selftestresults
        ? htmlToMarkdown(bug.Selftestresults, imageOutcomes)
        : '';

    if (reasonMd || counterplanMd || selfTestMd) {
        lines.push('## Diagnostic & Resolution Notes', '');
        if (reasonMd) {
            lines.push('### Bug Reason', '', reasonMd, '');
        }
        if (counterplanMd) {
            lines.push('### Counterplan', '', counterplanMd, '');
        }
        if (selfTestMd) {
            lines.push('### Self-Test Results', '', selfTestMd, '');
        }
    }

    const mediaAttachments = attachmentOutcomes.filter((a) => a.category === 'media');
    const logAttachments = attachmentOutcomes.filter((a) => a.category === 'log');
    const inlineImages = [...imageOutcomes.values()];

    lines.push('## Media', '');
    if (inlineImages.length === 0 && mediaAttachments.length === 0) {
        lines.push('(none)');
    } else {
        for (const img of inlineImages) {
            if (img.localPath) {
                lines.push(
                    `- [inline] \`./media/${img.target.fileName}\` <- ${img.target.downloadUrl}`,
                );
            } else {
                lines.push(
                    `- [inline] ${img.target.fileName} <- ${img.target.downloadUrl} [ERROR: ${img.error ?? 'download failed'}]`,
                );
            }
        }
        for (const item of mediaAttachments) {
            if (item.localPath) {
                lines.push(
                    `- [${item.file.id}] \`./media/${path.basename(item.localPath)}\` (${item.file.size} bytes) <- ${item.downloadUrl}`,
                );
            } else {
                lines.push(
                    `- [${item.file.id}] ${item.file.title || item.file.name} <- ${item.downloadUrl} [ERROR: ${item.downloadError ?? 'download failed'}]`,
                );
            }
        }
    }
    lines.push('');

    const hasLogcatTmp = logAttachments.some(
        (item) => (item.extracted?.logcatDirs.length ?? 0) > 0,
    );

    lines.push('## Logs & Attachments', '');
    if (hasLogcatTmp) {
        lines.push(
            '> **Agent Log Inspection Guide**: Timestamped log files inside `tmp/` can be very large in aggregate. Pick specific timestamped `.log` files matching the failure window or filter with `grep`/`rg` inside the listed `tmp/` directory instead of reading entire log directories.',
            '',
        );
    }

    if (logAttachments.length === 0) {
        lines.push('(none)');
    } else {
        for (const item of logAttachments) {
            if (!item.localPath) {
                lines.push(
                    `- [${item.file.id}] ${item.file.title || item.file.name} <- ${item.downloadUrl} [ERROR: ${item.downloadError ?? 'download failed'}]`,
                );
                continue;
            }
            lines.push(
                `- [${item.file.id}] \`./log/${path.basename(item.localPath)}\` (${item.file.size} bytes) <- ${item.downloadUrl}`,
            );
            if (item.extracted) {
                const relExtracted = `./${path.relative(bugLogDir, item.extracted.extractedDir).replace(/\\/g, '/')}/`;
                lines.push(`  - Extracted: \`${relExtracted}\``);
                for (const logcat of item.extracted.logcatDirs) {
                    lines.push(formatLogcatSummaryLine(bugLogDir, logcat));
                }
            } else if (item.extractError) {
                lines.push(`  - Extraction warning: ${item.extractError}`);
            }
        }
    }
    lines.push('');

    const attachmentById = new Map<number, AttachmentOutcome>();
    for (const item of attachmentOutcomes) {
        attachmentById.set(item.file.id, item);
    }

    lines.push('## Actions', '');
    if (actions.length === 0) {
        lines.push('(none)');
    } else {
        for (const action of actions) {
            const extraSuffix =
                action.extra && action.extra.trim().length > 0 ? ` (${action.extra.trim()})` : '';
            lines.push(
                `### #${action.id} [${action.date}] ${action.actor} - ${action.action}${extraSuffix}`,
            );

            const renderedComment = htmlToMarkdown(action.comment, imageOutcomes);
            if (renderedComment.length > 0) {
                lines.push('', renderedComment);
            }

            if (action.history.length > 0) {
                lines.push('');
                for (const item of action.history) {
                    const oldDisplay = formatHistoryValue(item.oldValue || item.old, imageOutcomes);
                    const newDisplay = formatHistoryValue(item.newValue || item.new, imageOutcomes);
                    const diffDisplay = item.diff ? formatHistoryValue(item.diff, imageOutcomes) : '';
                    if (oldDisplay || newDisplay) {
                        lines.push(`- ${item.field}: \`${oldDisplay}\` -> \`${newDisplay}\``);
                    } else if (diffDisplay) {
                        lines.push(`- ${item.field}: \`${diffDisplay}\``);
                    }
                }
            }

            const actionFileList = Object.values(action.files);
            if (actionFileList.length > 0) {
                lines.push('');
                for (const f of actionFileList) {
                    const outcome = attachmentById.get(f.id);
                    if (outcome?.localPath) {
                        const relFile = `./${path.relative(bugLogDir, outcome.localPath).replace(/\\/g, '/')}`;
                        const extractedNote = outcome.extracted
                            ? ` (extracted: \`./${path.relative(bugLogDir, outcome.extracted.extractedDir).replace(/\\/g, '/')}/\`)`
                            : outcome.extractError
                              ? ` (extraction failed: ${outcome.extractError})`
                              : '';
                        lines.push(`- File [${f.id}]: \`${relFile}\`${extractedNote}`);
                    } else if (outcome?.downloadError) {
                        lines.push(
                            `- File [${f.id}]: ${f.title || f.name} (download failed: ${outcome.downloadError})`,
                        );
                    } else {
                        lines.push(`- File [${f.id}]: ${f.title || f.name}`);
                    }
                }
            }
            lines.push('');
        }
    }

    return `${lines.join('\n')}\n`;
}

export interface LinkBugLogResult {
    mainBugLogDir: string;
    worktreeBugLogPath: string;
    created: boolean;
}

/**
 * Links `<mainWorkspacePath>/BugLog` into `<worktreePath>/BugLog` using a directory symbolic link
 * so BugLog artifacts written from a worktree persist in the main workspace after worktree removal.
 * Keeps `addWorktree` decoupled from BugLog storage concerns.
 */
export async function linkBugLogToWorktree(
    mainWorkspacePath: string,
    worktreePath: string,
): Promise<LinkBugLogResult> {
    if (typeof mainWorkspacePath !== 'string' || mainWorkspacePath.trim().length === 0) {
        throw new Error('mainWorkspacePath must be a non-empty string');
    }
    if (typeof worktreePath !== 'string' || worktreePath.trim().length === 0) {
        throw new Error('worktreePath must be a non-empty string');
    }

    const resolvedMain = path.resolve(mainWorkspacePath);
    const resolvedWorktree = path.resolve(worktreePath);
    const mainBugLogDir = path.join(resolvedMain, 'BugLog');
    const worktreeBugLogPath = path.join(resolvedWorktree, 'BugLog');

    await mkdir(mainBugLogDir, { recursive: true });
    await mkdir(resolvedWorktree, { recursive: true });

    const canonicalMainBugLog = await realpath(mainBugLogDir);

    let existingStat: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
        existingStat = await lstat(worktreeBugLogPath);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno !== 'ENOENT') {
            throw err;
        }
    }

    if (existingStat) {
        if (!existingStat.isSymbolicLink()) {
            throw new Error(
                `Cannot link BugLog at '${worktreeBugLogPath}': non-symlink entry already exists`,
            );
        }
        const rawTarget = await readlink(worktreeBugLogPath);
        const resolvedTarget = path.resolve(path.dirname(worktreeBugLogPath), rawTarget);
        const canonicalTarget = await realpath(resolvedTarget).catch(() => resolvedTarget);
        if (canonicalTarget === canonicalMainBugLog) {
            return {
                mainBugLogDir: canonicalMainBugLog,
                worktreeBugLogPath,
                created: false,
            };
        }
        await rm(worktreeBugLogPath, { force: true });
    }

    await symlink(canonicalMainBugLog, worktreeBugLogPath, 'dir');
    return {
        mainBugLogDir: canonicalMainBugLog,
        worktreeBugLogPath,
        created: true,
    };
}

/**
 * Materializes `<worktreePath>/BugLog/<bugId>/<YYYYMMDD-HHmmss>/` with `bug.json`, `bug.md`,
 * `media/` (inline HTML screenshots & media attachments), and `log/` (non-media attachments plus
 * `extracted/<fileId>-<stem>/` and consolidated `logcat/tmp/` directories).
 *
 * Individual attachment download, inline image download, or archive extraction failures degrade
 * gracefully into warnings recorded in `bug.md`, while caller `AbortSignal` cancellations aborts
 * immediately.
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
    const mediaDir = path.join(bugLogDir, 'media');
    const logDir = path.join(bugLogDir, 'log');
    const extractedRootDir = path.join(logDir, 'extracted');

    await mkdir(mediaDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const warnings: string[] = [];
    const downloadedFiles: string[] = [];
    const downloadedImages: BugLogInlineImage[] = [];
    const extractedArchives: BugLogExtractedArchive[] = [];

    // 1. Download deduplicated inline HTML <img> screenshots into media/
    const imageTargets = collectInlineImageTargets(options.detail);
    const imageOutcomes = new Map<string, InlineImageOutcome>();

    for (const target of imageTargets) {
        if (options.signal?.aborted) {
            throw ArchiveError.aborted('BugLog inline image download aborted');
        }
        const destPath = path.join(mediaDir, target.fileName);
        try {
            await options.zentao.downloadFile(target.downloadUrl, destPath, {
                timeoutMs: downloadTimeoutMs,
                ...(options.signal !== undefined && { signal: options.signal }),
            });
            imageOutcomes.set(target.fileName.toLowerCase(), {
                target,
                localPath: destPath,
            });
            downloadedImages.push({
                downloadUrl: target.downloadUrl,
                localPath: destPath,
                fileName: target.fileName,
                alt: target.altLabel,
            });
        } catch (err) {
            if (isCancellationError(err, options.signal)) {
                throw err;
            }
            const msg = formatErrorMessage(err);
            log.warn(`Inline image download failed for ${target.downloadUrl}: ${msg}`);
            warnings.push(`Inline image \`${target.fileName}\` download failed (${target.downloadUrl}): ${msg}`);
            imageOutcomes.set(target.fileName.toLowerCase(), {
                target,
                error: msg,
            });
        }
    }

    // 2. Download deduplicated bug & action attachments (webPath preferred) + extract archives
    const files = collectUniqueBugFiles(options.detail);
    const attachmentOutcomes: AttachmentOutcome[] = [];

    for (const file of files) {
        if (options.signal?.aborted) {
            throw ArchiveError.aborted('BugLog attachment download aborted');
        }
        const filename = buildSafeAttachmentFilename(file);
        const category = classifyAttachmentCategory(file, filename);
        const targetDir = category === 'media' ? mediaDir : logDir;
        const destPath = path.join(targetDir, filename);
        const downloadUrl = selectAttachmentDownloadUrl(file);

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
            downloadedFiles.push(destPath);
        } catch (err) {
            if (isCancellationError(err, options.signal)) {
                throw err;
            }
            const msg = formatErrorMessage(err);
            log.warn(`Attachment download failed for file ${file.id} (${downloadUrl}): ${msg}`);
            warnings.push(`Attachment #${file.id} \`${filename}\` download failed (${downloadUrl}): ${msg}`);
            outcome.downloadError = msg;
            attachmentOutcomes.push(outcome);
            continue;
        }

        if (category === 'log' && detectArchiveFormat(filename) !== undefined) {
            const archiveDirName = stripArchiveExtension(filename);
            const extractDest = path.join(extractedRootDir, archiveDirName);
            try {
                await mkdir(extractedRootDir, { recursive: true });
                await extractArchive(destPath, extractDest, {
                    timeoutMs: extractTimeoutMs,
                    ...(options.signal !== undefined && { signal: options.signal }),
                });

                let logcatDirs: ConsolidatedLogcatSummary[] = [];
                try {
                    logcatDirs = await consolidateLogcatDirectories(extractDest, {
                        timeoutMs: extractTimeoutMs,
                        ...(options.signal !== undefined && { signal: options.signal }),
                    });
                } catch (logcatErr) {
                    if (isCancellationError(logcatErr, options.signal)) {
                        throw logcatErr;
                    }
                    const lMsg = formatErrorMessage(logcatErr);
                    log.warn(`Logcat consolidation failed inside ${extractDest}: ${lMsg}`);
                    warnings.push(
                        `Logcat consolidation warning in \`${archiveDirName}\`: ${lMsg}`,
                    );
                }

                const extractedRecord: BugLogExtractedArchive = {
                    fileId: file.id,
                    archivePath: destPath,
                    extractedDir: extractDest,
                    logcatDirs,
                };
                outcome.extracted = extractedRecord;
                extractedArchives.push(extractedRecord);
            } catch (extractErr) {
                if (isCancellationError(extractErr, options.signal)) {
                    throw extractErr;
                }
                const eMsg = formatErrorMessage(extractErr);
                log.warn(`Archive extraction failed for ${destPath}: ${eMsg}`);
                warnings.push(`Archive #${file.id} \`${filename}\` extraction failed: ${eMsg}`);
                outcome.extractError = eMsg;
            }
        }

        attachmentOutcomes.push(outcome);
    }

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

    return {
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
}

export interface WriteBugReportOptions {
    bugLogDir: string;
    bugId: BugId | number;
    title: string;
    reportText: string;
    stopReason?: string | undefined;
    createdAt?: Date | undefined;
}

export interface AppendBugReportFollowUpOptions {
    bugLogDir: string;
    bugId: BugId | number;
    title: string;
    prompt: string;
    answer: string;
    stopReason?: string | undefined;
    timestamp?: Date | undefined;
}

function formatReadableTimestamp(date: Date): string {
    return (
        `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
        `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    );
}

/**
 * Writes the initial RCA analysis output to `<bugLogDir>/report.md`.
 */
export async function writeBugReportMarkdown(options: WriteBugReportOptions): Promise<string> {
    const reportPath = path.join(options.bugLogDir, 'report.md');
    const timestamp = formatReadableTimestamp(options.createdAt ?? new Date());
    const statusNote =
        options.stopReason && options.stopReason !== 'end_turn'
            ? `中断（${options.stopReason}）`
            : '已完成';
    const body = normalizeRcaReportMarkdown(options.reportText) || options.reportText.trim();
    const startsWithHeading = /^#{1,3}[ \t]+/.test(body);

    const sections = [
        `# Bug #${options.bugId} RCA 分析报告`,
        '',
        `- **标题：** ${options.title}`,
        `- **生成时间：** ${timestamp}`,
        `- **分析状态：** ${statusNote}`,
        '',
        ...(startsWithHeading ? [body, ''] : ['## 根因分析', '', body, '']),
    ];

    await mkdir(options.bugLogDir, { recursive: true });
    await writeFile(reportPath, sections.join('\n'), 'utf8');
    return reportPath;
}

/**
 * Appends a follow-up Q&A section to `<bugLogDir>/report.md`, creating the report file
 * with a minimal header if it does not exist yet.
 */
export async function appendBugReportFollowUp(
    options: AppendBugReportFollowUpOptions,
): Promise<string> {
    const reportPath = path.join(options.bugLogDir, 'report.md');
    const timestamp = formatReadableTimestamp(options.timestamp ?? new Date());
    const statusSuffix =
        options.stopReason && options.stopReason !== 'end_turn'
            ? `（中断：${options.stopReason}）`
            : '';
    const answer = normalizeRcaReportMarkdown(options.answer) || options.answer.trim();

    await mkdir(options.bugLogDir, { recursive: true });
    try {
        await readFile(reportPath, 'utf8');
    } catch {
        const header = [
            `# Bug #${options.bugId} RCA 分析报告`,
            '',
            `- **标题：** ${options.title}`,
            `- **更新时间：** ${timestamp}`,
            '',
        ].join('\n');
        await writeFile(reportPath, header, 'utf8');
    }

    const entry = [
        '',
        `## 追问记录 (${timestamp})${statusSuffix}`,
        '',
        '**问题：**',
        options.prompt.trim(),
        '',
        '**回复：**',
        answer,
        '',
    ].join('\n');

    await appendFile(reportPath, entry, 'utf8');
    return reportPath;
}
