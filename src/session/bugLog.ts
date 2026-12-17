import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type BugId, type ZenTaoBugDetailData, type ZenTaoBugFile } from '../zentao';
import { type SessionZenTaoClient } from './types/SessionTypes';

export interface PrepareBugLogOptions {
    worktreePath: string;
    bugId: BugId;
    detail: ZenTaoBugDetailData;
    zentao: SessionZenTaoClient;
    now?: Date | undefined;
    signal?: AbortSignal | undefined;
}

export interface BugLogMaterializationResult {
    bugLogDir: string;
    detailJsonPath: string;
    summaryMarkdownPath: string;
    downloadedFiles: string[];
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
 */
export function buildSafeAttachmentFilename(file: ZenTaoBugFile): string {
    const rawName = (file.title.trim() || file.name.trim() || `file-${file.id}`).trim();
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

function formatBugMarkdown(
    detail: ZenTaoBugDetailData,
    attachments: ReadonlyArray<{ file: ZenTaoBugFile; localPath: string }>,
): string {
    const { bug, actions } = detail;
    const lines: string[] = [
        `# Bug #${bug.id}: ${bug.title}`,
        '',
        `- Status: ${bug.status}`,
        `- Assigned To: ${bug.assignedTo ?? 'N/A'}`,
        `- Opened By: ${bug.openedBy ?? 'N/A'}`,
        `- Opened Date: ${bug.openedDate ?? 'N/A'}`,
        '',
        '## Steps',
        '',
        bug.steps || '(empty)',
        '',
        '## Attachments',
        '',
    ];

    if (attachments.length === 0) {
        lines.push('(none)');
    } else {
        for (const item of attachments) {
            lines.push(
                `- [${item.file.id}] ${path.basename(item.localPath)} (${item.file.size} bytes) <- ${item.file.url}`,
            );
        }
    }

    lines.push('', '## Actions', '');
    if (actions.length === 0) {
        lines.push('(none)');
    } else {
        for (const action of actions) {
            lines.push(`### #${action.id} [${action.date}] ${action.actor} - ${action.action}`);
            if (action.comment.trim().length > 0) {
                lines.push('', action.comment);
            }
            if (action.history.length > 0) {
                lines.push('');
                for (const item of action.history) {
                    lines.push(`- ${item.field}: \`${item.old}\` -> \`${item.new}\``);
                }
            }
            const actionFileList = Object.values(action.files);
            if (actionFileList.length > 0) {
                lines.push(
                    `- Files: ${actionFileList.map((f) => `${f.id}:${f.title || f.name}`).join(', ')}`,
                );
            }
            lines.push('');
        }
    }

    return `${lines.join('\n')}\n`;
}

/**
 * Materializes `<worktreePath>/BugLog/<bugId>/<YYYYMMDD-HHmmss>/` containing `bug.json`,
 * `bug.md`, and deduplicated attachments downloaded via {@link SessionZenTaoClient.downloadFile}.
 */
export async function prepareBugLogDirectory(
    options: PrepareBugLogOptions,
): Promise<BugLogMaterializationResult> {
    const now = options.now ?? new Date();
    const bugLogDir = await createUniqueBugLogDir(options.worktreePath, options.bugId, now);
    const files = collectUniqueBugFiles(options.detail);

    const downloaded: Array<{ file: ZenTaoBugFile; localPath: string }> = [];
    for (const file of files) {
        const filename = buildSafeAttachmentFilename(file);
        const destPath = path.join(bugLogDir, filename);
        await options.zentao.downloadFile(
            file.url,
            destPath,
            options.signal !== undefined ? { signal: options.signal } : undefined,
        );
        downloaded.push({ file, localPath: destPath });
    }

    const detailJsonPath = path.join(bugLogDir, 'bug.json');
    const summaryMarkdownPath = path.join(bugLogDir, 'bug.md');

    await writeFile(detailJsonPath, `${JSON.stringify(options.detail, null, 2)}\n`, 'utf8');
    await writeFile(summaryMarkdownPath, formatBugMarkdown(options.detail, downloaded), 'utf8');

    return {
        bugLogDir,
        detailJsonPath,
        summaryMarkdownPath,
        downloadedFiles: downloaded.map((item) => item.localPath),
    };
}
