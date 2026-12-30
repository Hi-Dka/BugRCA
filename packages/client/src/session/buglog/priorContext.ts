import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { type BugId, type ZenTaoBugDetailData } from '../../zentao';
import { type BugLogPriorContext } from './types';

const BUGLOG_TIMESTAMP_SUBDIR_REGEX = /^(\d{8}-\d{6})(?:-(\d+))?$/;

/**
 * Parses a BugLog timestamped subdirectory name (`YYYYMMDD-HHmmss` with optional `-<suffix>`) into sortable components.
 *
 * @param name - Subdirectory basename to parse.
 * @returns An object containing `stamp` and numeric `suffix`, or `undefined` if `name` does not match the timestamp pattern.
 */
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

/**
 * Parses a serialized `bug.json` payload and returns the maximum numeric `action.id` found in its `actions` array.
 *
 * @param rawJson - Raw UTF-8 JSON string read from a prior `bug.json` file.
 * @returns The highest finite action ID (or `0` when `actions` is empty), or `undefined` if JSON parsing fails or `actions` is not an array.
 */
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

/**
 * Scans sibling timestamped BugLog directories for a bug (newest first, excluding `currentBugLogDir`) to locate the latest prior `bug.json` action ID and non-empty `report.md`.
 * Computes `newActions` in `detail` whose IDs exceed `priorMaxActionId` so re-analysis runs can focus on incremental updates.
 *
 * @param worktreePath - Workspace or worktree root containing the `BugLog` directory.
 * @param bugId - Target ZenTao bug ID.
 * @param currentBugLogDir - Path of the newly created BugLog directory to exclude from scanning.
 * @param detail - Current ZenTao bug detail payload used to filter incremental actions.
 * @returns A `BugLogPriorContext` when a prior `bug.json` or `report.md` is found; otherwise `undefined`.
 */
export async function scanPriorBugLogContext(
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
        .filter(
            (item): item is { name: string; order: { stamp: string; suffix: number } } =>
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
    if (priorMaxActionId !== undefined) result.priorMaxActionId = priorMaxActionId;
    if (priorReportPath !== undefined) result.priorReportPath = priorReportPath;
    return result;
}
