import {
    lstat,
    mkdir,
    readdir,
    readFile,
    readlink,
    realpath,
    rename,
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
import {
    type BugId,
    type ZenTaoBugAction,
    type ZenTaoBugDetailData,
    type ZenTaoBugFile,
    toBugId,
} from '../zentao';
import { extractPriorReportSummary, normalizeRcaReportMarkdown } from './reportFormat';
import {
    type InlineImageOutcome,
    collectInlineImageTargets,
    htmlToMarkdown,
} from './htmlToMarkdown';
import { type SessionZenTaoClient } from './types/SessionTypes';

export { collectInlineImageTargets, htmlToMarkdown };

const log = logger.tag('bugLog');

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 300_000;
const DEFAULT_DOWNLOAD_CONCURRENCY = 3;
const BUGLOG_ARCHIVE_DIR_NAME = 'archive';
const BUGLOG_TIMESTAMP_SUBDIR_REGEX = /^(\d{8}-\d{6})(?:-(\d+))?$/;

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

export interface BugLogPriorContext {
    previousDir: string;
    priorMaxActionId?: number | undefined;
    priorReportPath?: string | undefined;
    priorReportRelativePath?: string | undefined;
    priorReportSummary?: string | undefined;
    newActions: readonly ZenTaoBugAction[];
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
    priorContext?: BugLogPriorContext | undefined;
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

async function moveDirectoryMergingEntries(
    srcDir: string,
    destDir: string,
): Promise<boolean> {
    try {
        await lstat(srcDir);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            return false;
        }
        throw err;
    }

    await mkdir(path.dirname(destDir), { recursive: true });

    let destExists = true;
    try {
        await lstat(destDir);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            destExists = false;
        } else {
            throw err;
        }
    }

    if (!destExists) {
        await rename(srcDir, destDir);
        return true;
    }

    const entries = await readdir(srcDir);
    for (const entry of entries) {
        const fromPath = path.join(srcDir, entry);
        let toPath = path.join(destDir, entry);
        let suffix = 1;
        while (true) {
            try {
                await lstat(toPath);
                toPath = path.join(destDir, `${entry}-merged-${suffix}`);
                suffix += 1;
            } catch {
                break;
            }
        }
        await rename(fromPath, toPath);
    }
    await rm(srcDir, { recursive: true, force: true });
    return true;
}

/**
 * Moves `<repoPath>/BugLog/<bugId>` to `<repoPath>/BugLog/archive/<bugId>` upon session close
 * so heavy raw logs and prior reports are isolated cleanly until the bug is reopened.
 */
export async function archiveBugLogDirectory(
    repoPath: string,
    bugIdInput: BugId | number,
): Promise<boolean> {
    const bugId = toBugId(bugIdInput, 'bugId');
    const resolvedRepo = path.resolve(repoPath);
    const activeBugDir = path.join(resolvedRepo, 'BugLog', String(bugId));
    const archiveBugDir = path.join(
        resolvedRepo,
        'BugLog',
        BUGLOG_ARCHIVE_DIR_NAME,
        String(bugId),
    );
    return moveDirectoryMergingEntries(activeBugDir, archiveBugDir);
}

/**
 * Restores `<repoPath>/BugLog/archive/<bugId>` back to `<repoPath>/BugLog/<bugId>` when a bug
 * is reopened or reassigned so historical session directories remain accessible for context delta checks.
 */
export async function restoreArchivedBugLogDirectory(
    repoPath: string,
    bugIdInput: BugId | number,
): Promise<boolean> {
    const bugId = toBugId(bugIdInput, 'bugId');
    const resolvedRepo = path.resolve(repoPath);
    const archiveBugDir = path.join(
        resolvedRepo,
        'BugLog',
        BUGLOG_ARCHIVE_DIR_NAME,
        String(bugId),
    );
    const activeBugDir = path.join(resolvedRepo, 'BugLog', String(bugId));
    return moveDirectoryMergingEntries(archiveBugDir, activeBugDir);
}

function parseTimestampDirOrder(name: string): { stamp: string; suffix: number } | undefined {
    const match = BUGLOG_TIMESTAMP_SUBDIR_REGEX.exec(name);
    if (!match || !match[1]) {
        return undefined;
    }
    const suffix = match[2] ? Number(match[2]) : 1;
    return {
        stamp: match[1],
        suffix: Number.isFinite(suffix) ? suffix : 1,
    };
}

function extractMaxActionIdFromBugJson(rawJson: string): number | undefined {
    try {
        const parsed = JSON.parse(rawJson) as { actions?: Array<{ id?: unknown }> } | null;
        if (!parsed || !Array.isArray(parsed.actions)) {
            return undefined;
        }
        let maxId = 0;
        for (const action of parsed.actions) {
            if (typeof action?.id === 'number' && Number.isFinite(action.id) && action.id > maxId) {
                maxId = action.id;
            }
        }
        return maxId;
    } catch {
        return undefined;
    }
}

async function scanPriorBugLogContext(
    worktreePath: string,
    bugId: BugId,
    currentBugLogDir: string,
    detail: ZenTaoBugDetailData,
): Promise<BugLogPriorContext | undefined> {
    const bugRootDir = path.join(worktreePath, 'BugLog', String(bugId));
    const currentBase = path.basename(currentBugLogDir);

    let dirents;
    try {
        dirents = await readdir(bugRootDir, { withFileTypes: true });
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            return undefined;
        }
        throw err;
    }

    const candidates = dirents
        .filter((d) => d.isDirectory() && d.name !== currentBase)
        .map((d) => ({ name: d.name, order: parseTimestampDirOrder(d.name) }))
        .filter((item): item is { name: string; order: { stamp: string; suffix: number } } =>
            item.order !== undefined,
        )
        .sort((a, b) => {
            if (a.order.stamp !== b.order.stamp) {
                return a.order.stamp > b.order.stamp ? -1 : 1;
            }
            return b.order.suffix - a.order.suffix;
        });

    if (candidates.length === 0) {
        return undefined;
    }

    let jsonDirName: string | undefined;
    let priorMaxActionId: number | undefined;
    let reportDirName: string | undefined;
    let priorReportPath: string | undefined;
    let priorReportSummary: string | undefined;

    for (const candidate of candidates) {
        const candidateDir = path.join(bugRootDir, candidate.name);
        if (jsonDirName === undefined) {
            try {
                const rawJson = await readFile(path.join(candidateDir, 'bug.json'), 'utf8');
                const parsedMax = extractMaxActionIdFromBugJson(rawJson);
                if (parsedMax !== undefined) {
                    jsonDirName = candidate.name;
                    priorMaxActionId = parsedMax;
                }
            } catch {
                // Ignore missing or unreadable prior bug.json
            }
        }
        if (reportDirName === undefined) {
            try {
                const candidateReportPath = path.join(candidateDir, 'report.md');
                const rawReport = await readFile(candidateReportPath, 'utf8');
                if (rawReport.trim().length > 0) {
                    reportDirName = candidate.name;
                    priorReportPath = await realpath(candidateReportPath).catch(
                        () => candidateReportPath,
                    );
                    const digest = extractPriorReportSummary(rawReport);
                    if (digest.length > 0) {
                        priorReportSummary = digest;
                    }
                }
            } catch {
                // Ignore missing or unreadable prior report.md
            }
        }
        if (jsonDirName !== undefined && reportDirName !== undefined) {
            break;
        }
    }

    const chosenPreviousName = jsonDirName ?? reportDirName;
    if (chosenPreviousName === undefined) {
        return undefined;
    }

    const previousDirRaw = path.join(bugRootDir, chosenPreviousName);
    const previousDir = await realpath(previousDirRaw).catch(() => previousDirRaw);
    const newActions =
        priorMaxActionId !== undefined
            ? detail.actions.filter((action) => action.id > priorMaxActionId)
            : [];

    const result: BugLogPriorContext = {
        previousDir,
        newActions,
    };
    if (priorMaxActionId !== undefined) {
        result.priorMaxActionId = priorMaxActionId;
    }
    if (priorReportPath !== undefined && reportDirName !== undefined) {
        result.priorReportPath = priorReportPath;
        result.priorReportRelativePath = `../${reportDirName}/report.md`;
    }
    if (priorReportSummary !== undefined) {
        result.priorReportSummary = priorReportSummary;
    }
    return result;
}

async function mapWithConcurrency<T, R>(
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

function renderActionMarkdownLines(
    action: ZenTaoBugAction,
    bugLogDir: string,
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>,
    attachmentById: ReadonlyMap<number, AttachmentOutcome>,
): string[] {
    const lines: string[] = [];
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
    return lines;
}

function formatBugMarkdown(params: {
    bugLogDir: string;
    detail: ZenTaoBugDetailData;
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>;
    attachmentOutcomes: readonly AttachmentOutcome[];
    warnings: readonly string[];
    priorContext?: BugLogPriorContext | undefined;
}): string {
    const { bugLogDir, detail, imageOutcomes, attachmentOutcomes, warnings, priorContext } = params;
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

    const attachmentById = new Map<number, AttachmentOutcome>();
    for (const item of attachmentOutcomes) {
        attachmentById.set(item.file.id, item);
    }

    if (priorContext) {
        lines.push('## Prior Session History', '');
        lines.push(
            `- Previous BugLog Dir: \`../${path.basename(priorContext.previousDir)}/\``,
        );
        if (priorContext.priorReportRelativePath) {
            lines.push(`- Previous Report: \`${priorContext.priorReportRelativePath}\``);
        }
        if (priorContext.priorMaxActionId !== undefined) {
            lines.push(`- Prior Max Action ID: #${priorContext.priorMaxActionId}`);
        }
        lines.push('');
        if (priorContext.priorReportSummary) {
            lines.push('### Previous Report Summary', '', priorContext.priorReportSummary, '');
        }
        lines.push(
            `### New Actions${priorContext.priorMaxActionId !== undefined ? ` (Since Action #${priorContext.priorMaxActionId})` : ''}`,
            '',
        );
        if (priorContext.newActions.length === 0) {
            lines.push('(none)', '');
        } else {
            for (const action of priorContext.newActions) {
                lines.push(
                    ...renderActionMarkdownLines(action, bugLogDir, imageOutcomes, attachmentById),
                );
            }
        }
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

    lines.push('## Actions', '');
    if (actions.length === 0) {
        lines.push('(none)');
    } else {
        for (const action of actions) {
            lines.push(
                ...renderActionMarkdownLines(action, bugLogDir, imageOutcomes, attachmentById),
            );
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

    // 1. Download deduplicated inline HTML <img> screenshots into media/ (bounded concurrency)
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
                const msg = formatErrorMessage(err);
                return { target, ok: false as const, error: msg };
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

    // 2. Download deduplicated bug & action attachments concurrently (no size cap) + extract archives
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
                        itemWarnings.push(
                            `Logcat consolidation warning in \`${archiveDirName}\`: ${lMsg}`,
                        );
                    }

                    outcome.extracted = {
                        fileId: file.id,
                        archivePath: destPath,
                        extractedDir: extractDest,
                        logcatDirs,
                    };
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
        if (res.outcome.localPath) {
            downloadedFiles.push(res.outcome.localPath);
        }
        if (res.outcome.extracted) {
            extractedArchives.push(res.outcome.extracted);
        }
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
            priorContext,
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
        ...(priorContext !== undefined && { priorContext }),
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
