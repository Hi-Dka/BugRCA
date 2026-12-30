import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { type PermissionRequestContext, type PermissionRequestHandler } from '../../agent';
import { isRecord } from '@bugrca/shared';

const FILE_WRITE_TOOL_NAMES = new Set([
    'write',
    'write_file',
    'write_to_file',
    'edit',
    'edit_file',
    'create_file',
    'replace_file_content',
]);

const RAW_INPUT_PATH_KEYS = ['file_path', 'path', 'filePath', 'target_file'] as const;

/**
 * Configuration for auto-approving agent file edits that target a bug session's `report.md` path.
 */
export interface ReportWriteAllowOptions {
    reportPaths: readonly string[];
    cwd?: string | undefined;
    allowExistingUpdate?: boolean | undefined;
}

/**
 * Resolves `targetPath` and canonicalizes its parent directory via `realpathSync` to normalize symlinks while allowing non-existent leaf files.
 *
 * @param targetPath - File path to canonicalize.
 * @returns Canonicalized path with symlinked parent directories resolved, or the plain resolved path if the parent does not exist.
 */
function canonicalizePath(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    try {
        const realParent = realpathSync(path.dirname(resolved));
        return path.join(realParent, path.basename(resolved));
    } catch {
        return resolved;
    }
}

/**
 * Builds a set containing both resolved and parent-canonicalized forms of all non-empty allowed report paths.
 *
 * @param reportPaths - Allowed `report.md` file paths.
 * @returns Set of normalized path strings permitted for auto-approved writes.
 */
function buildAllowedPathSet(reportPaths: readonly string[]): Set<string> {
    const allowed = new Set<string>();
    for (const raw of reportPaths) {
        if (typeof raw !== 'string' || raw.trim().length === 0) {
            continue;
        }
        const resolved = path.resolve(raw);
        allowed.add(resolved);
        allowed.add(canonicalizePath(resolved));
    }
    return allowed;
}

/**
 * Checks whether a permission request represents a file-editing tool call based on `context.kind` or known write/edit tool names.
 *
 * @param context - Agent permission request context.
 * @returns `true` if the tool call is a file edit operation; otherwise `false`.
 */
function isFileEditTool(context: PermissionRequestContext): boolean {
    if (context.kind !== undefined) {
        return context.kind === 'edit';
    }
    const normalizedName = context.name?.trim().toLowerCase();
    return normalizedName !== undefined && FILE_WRITE_TOOL_NAMES.has(normalizedName);
}

/**
 * Extracts all unique non-empty candidate target file paths from a permission request's `locations` and `rawInput` path keys.
 *
 * @param context - Agent permission request context.
 * @returns Deduplicated array of candidate file path strings.
 */
function extractCandidateTargetPaths(context: PermissionRequestContext): string[] {
    const found = new Set<string>();
    if (Array.isArray(context.locations)) {
        for (const loc of context.locations) {
            if (typeof loc?.path === 'string' && loc.path.trim().length > 0) {
                found.add(loc.path.trim());
            }
        }
    }
    if (isRecord(context.rawInput)) {
        for (const key of RAW_INPUT_PATH_KEYS) {
            const rawVal = context.rawInput[key];
            if (typeof rawVal === 'string' && rawVal.trim().length > 0) {
                found.add(rawVal.trim());
            }
        }
    }
    return [...found];
}

/**
 * Checks whether a file-edit permission request targets exclusively paths contained in `allowedSet`, resolving relative paths against `cwd`.
 *
 * @param context - Agent permission request context to evaluate.
 * @param allowedSet - Set of resolved and canonicalized permitted report paths.
 * @param cwd - Optional absolute working directory used to resolve relative candidate paths.
 * @returns `true` if the request is a file edit and every candidate target path matches `allowedSet`; otherwise `false`.
 */
function matchesAllowedReportPaths(
    context: PermissionRequestContext,
    allowedSet: ReadonlySet<string>,
    cwd: string | undefined,
): boolean {
    if (!isFileEditTool(context) || allowedSet.size === 0) {
        return false;
    }

    const candidates = extractCandidateTargetPaths(context);
    if (candidates.length === 0) {
        return false;
    }

    for (const rawCandidate of candidates) {
        let resolved: string;
        if (path.isAbsolute(rawCandidate)) {
            resolved = path.resolve(rawCandidate);
        } else if (cwd && path.isAbsolute(cwd)) {
            resolved = path.resolve(cwd, rawCandidate);
        } else {
            return false;
        }

        if (!allowedSet.has(resolved) && !allowedSet.has(canonicalizePath(resolved))) {
            return false;
        }
    }

    return true;
}

/**
 * Checks whether any of the configured report paths already exists on disk.
 *
 * @param reportPaths - Candidate `report.md` file paths to check.
 * @returns `true` if at least one path exists; otherwise `false`.
 */
function reportAlreadyExists(reportPaths: readonly string[]): boolean {
    return reportPaths.some((targetPath) => existsSync(targetPath));
}

/**
 * Wraps a permission handler so edits strictly targeting `<bugLogDir>/report.md` are
 * auto-approved throughout the turn that creates `report.md` (including same-turn
 * self-edits after the initial write) or when `allowExistingUpdate` is true for resumed
 * interrupted analysis, while all other paths and subsequent-turn edits to an existing
 * `report.md` delegate to `baseHandler`.
 */
export function wrapPermissionHandlerWithReportWriteAllow(
    baseHandler: PermissionRequestHandler | undefined,
    options: ReportWriteAllowOptions,
): PermissionRequestHandler {
    const allowedSet = buildAllowedPathSet(options.reportPaths);
    const existedBeforeTurn = reportAlreadyExists(options.reportPaths);

    return async (context) => {
        if (
            matchesAllowedReportPaths(context, allowedSet, options.cwd) &&
            (options.allowExistingUpdate === true || !existedBeforeTurn)
        ) {
            return 'allow_once';
        }

        if (baseHandler) {
            return baseHandler(context);
        }
        return 'reject_once';
    };
}
