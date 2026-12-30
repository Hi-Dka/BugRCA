import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type ReportFileDiff, type ReportFileSnapshot } from './types';

const REPORT_FILENAME = 'report.md';

/**
 * Resolves the deduplicated list of allowed `report.md` paths from the optional worktree and persistent BugLog directories.
 *
 * @param worktreeBugLogDir - Optional BugLog directory path inside the session worktree.
 * @param persistentBugLogDir - Optional canonical BugLog directory path in the main workspace.
 * @returns Array of unique resolved `report.md` paths.
 */
export function resolveAllowedReportPaths(
    worktreeBugLogDir: string | undefined,
    persistentBugLogDir: string | undefined,
): string[] {
    const resolved = new Set<string>();
    for (const dir of [worktreeBugLogDir, persistentBugLogDir]) {
        if (typeof dir === 'string' && dir.trim().length > 0) {
            resolved.add(path.resolve(dir, REPORT_FILENAME));
        }
    }
    return [...resolved];
}

/**
 * Captures an existence and content snapshot of `<bugLogDir>/report.md` for change detection across an agent turn.
 * Returns `{ existed: false, content: undefined }` when `bugLogDir` is empty or the file does not exist (`ENOENT`).
 *
 * @param bugLogDir - Optional BugLog directory containing `report.md`.
 * @returns A `ReportFileSnapshot` recording whether the report existed and its UTF-8 contents.
 */
export async function snapshotReportFile(
    bugLogDir: string | undefined,
): Promise<ReportFileSnapshot> {
    if (!bugLogDir || bugLogDir.trim().length === 0) {
        return { existed: false, content: undefined };
    }

    const reportPath = path.join(bugLogDir, REPORT_FILENAME);
    try {
        const content = await readFile(reportPath, 'utf8');
        return { existed: true, content };
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            return { existed: false, content: undefined };
        }
        throw err;
    }
}

/**
 * Compares before and after `report.md` snapshots to classify whether the report was created, updated, or unchanged.
 * Treats missing or whitespace-only `after` content as `'unchanged'`.
 *
 * @param before - Snapshot taken before the agent turn.
 * @param after - Snapshot taken after the agent turn.
 * @returns A `ReportFileDiff` with `change` and, for `'created'` or `'updated'`, the trimmed report `content`.
 */
export function diffReportFileSnapshot(
    before: ReportFileSnapshot,
    after: ReportFileSnapshot,
): ReportFileDiff {
    const afterTrimmed = after.content?.trim() ?? '';
    if (!after.existed || afterTrimmed.length === 0) {
        return { change: 'unchanged' };
    }

    if (!before.existed) {
        return { change: 'created', content: afterTrimmed };
    }

    const beforeTrimmed = before.content?.trim() ?? '';
    if (afterTrimmed !== beforeTrimmed) {
        return { change: 'updated', content: afterTrimmed };
    }

    return { change: 'unchanged' };
}
