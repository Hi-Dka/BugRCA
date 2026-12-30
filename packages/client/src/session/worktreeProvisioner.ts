import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { logger } from '@bugrca/shared';
import {
    GitError,
    addWorktree,
    deleteBranch,
    fetch,
    getCommonDir,
    listRemotes,
    pruneWorktrees,
    removeWorktree,
} from '../git';
import { addWorkspaceFolder, removeWorkspaceFolder } from '../workspace';
import { type BugId, type ZenTaoBugDetailData } from '../zentao';
import { linkBugLogToWorktree } from './buglog';
import { SessionError } from './errors/SessionError';

const log = logger.tag('worktreeProvisioner');

export const DEFAULT_FETCH_COOLDOWN_MS = 30_000;

export type RepoLockRunner = <T>(task: () => Promise<T>) => Promise<T>;

/**
 * Tracks resources created during `provisionBugWorktree` so `rollbackBugWorktree` can undo partial provisioning.
 */
export interface WorkspaceProvisionState {
    createdWorktreePath?: string | undefined;
    addedWorkspacePath?: string | undefined;
}

/**
 * Parameters required to provision a Git worktree, link `BugLog`, and register a VS Code workspace folder for a bug.
 */
export interface ProvisionBugWorktreeOptions {
    repoPath: string;
    worktreeRootDir: string;
    workspaceFilePath: string;
    bugId: BugId;
    worktreePath: string;
    branchName: string;
    startPoint?: string | undefined;
    signal: AbortSignal;
    withRepoLock: RepoLockRunner;
    fetchCooldownMs?: number | undefined;
    lastFetchAtByRef?: Map<string, number> | undefined;
    now?: (() => Date) | undefined;
}

/**
 * Parameters required to remove a bug's VS Code workspace folder, Git worktree, and temporary analysis branch.
 */
export interface TeardownBugWorktreeOptions {
    repoPath: string;
    workspaceFilePath: string;
    bugId: BugId;
    worktreePath?: string | undefined;
    branchName?: string | undefined;
    withRepoLock: RepoLockRunner;
}

/**
 * Throws an aborted `SessionError` if `signal` has been aborted.
 *
 * @param signal - Abort signal to check.
 * @param bugId - Bug identifier associated with the worktree operation.
 */
function throwIfAborted(signal: AbortSignal, bugId: BugId): void {
    if (signal.aborted) {
        throw SessionError.aborted(`Session operation aborted for bug ${bugId}`, bugId);
    }
}

/**
 * Ensures `/BugLog` is listed in `<commonDir>/info/exclude` so per-worktree symlinks stay untracked.
 */
export async function ensureBugLogGitExcluded(repoPath: string): Promise<void> {
    try {
        const commonDir = await getCommonDir(repoPath);
        const infoDir = path.join(commonDir, 'info');
        const excludePath = path.join(infoDir, 'exclude');
        await mkdir(infoDir, { recursive: true });

        let content = '';
        try {
            content = await readFile(excludePath, 'utf8');
        } catch (err) {
            const errno = (err as { code?: unknown } | null)?.code;
            if (errno !== 'ENOENT') {
                throw err;
            }
        }

        const existingLines = content.split(/\r?\n/).map((line) => line.trim());
        if (
            existingLines.includes('/BugLog') ||
            existingLines.includes('BugLog') ||
            existingLines.includes('BugLog/')
        ) {
            return;
        }

        const prefix = content.length === 0 || content.endsWith('\n') ? '' : '\n';
        await writeFile(excludePath, `${content}${prefix}/BugLog\n`, 'utf8');
    } catch (err) {
        log.debug(`Skipping .git/info/exclude update for ${repoPath}: ${String(err)}`);
    }
}

/**
 * Formats the display folder name used inside the VS Code `.code-workspace` file.
 */
export function formatWorkspaceFolderName(bugId: BugId, detail?: ZenTaoBugDetailData): string {
    if (!detail) {
        return `Bug#${bugId}`;
    }
    return `Bug#${bugId}: ${detail.bug.title}`;
}

/**
 * Parses a Git `startPoint` reference against known repository remotes to identify a remote-tracking branch.
 * Prefers the longest matching remote name and strips any leading `refs/remotes/` prefix.
 *
 * @param startPoint - Optional Git ref or branch name used as the worktree start point.
 * @param remotes - List of configured Git remote names in the repository.
 * @returns An object containing `remote`, `branch`, and `refKey`, or `undefined` when `startPoint` does not match a known remote.
 */
function parseRemoteBranchStartPoint(
    startPoint: string | undefined,
    remotes: readonly string[],
): { remote: string; branch: string; refKey: string } | undefined {
    const trimmed = startPoint?.trim();
    if (!trimmed || remotes.length === 0) {
        return undefined;
    }
    const normalized = trimmed.startsWith('refs/remotes/')
        ? trimmed.slice('refs/remotes/'.length)
        : trimmed;

    let matchedRemote: string | undefined;
    for (const remote of remotes) {
        if (
            normalized.startsWith(`${remote}/`) &&
            (!matchedRemote || remote.length > matchedRemote.length)
        ) {
            matchedRemote = remote;
        }
    }
    if (!matchedRemote) {
        return undefined;
    }
    const branch = normalized.slice(matchedRemote.length + 1);
    if (!branch) {
        return undefined;
    }
    return {
        remote: matchedRemote,
        branch,
        refKey: `${matchedRemote}/${branch}`,
    };
}

/**
 * Fetches the remote branch referenced by `options.startPoint` before creating a worktree, respecting per-ref fetch cooldowns.
 * Re-throws as an aborted `SessionError` if cancelled, and logs a warning while falling back to the local ref on non-abort Git failures.
 *
 * @param options - Worktree provisioning options containing `repoPath`, `startPoint`, cooldown settings, and `signal`.
 */
async function syncRemoteStartPointBeforeWorktree(
    options: ProvisionBugWorktreeOptions,
): Promise<void> {
    if (!options.startPoint) {
        return;
    }

    let remotes: string[];
    try {
        remotes = await listRemotes(options.repoPath, { signal: options.signal });
    } catch (err) {
        if (options.signal.aborted || (err instanceof GitError && err.kind === 'aborted')) {
            throw SessionError.aborted(
                `Session operation aborted for bug ${options.bugId}`,
                options.bugId,
            );
        }
        log.warn(
            `git remote inspection failed in ${options.repoPath}; skipping fetch for startPoint '${options.startPoint}': ${String(err)}`,
        );
        return;
    }

    const target = parseRemoteBranchStartPoint(options.startPoint, remotes);
    if (!target) {
        return;
    }

    const cooldownMs = options.fetchCooldownMs ?? DEFAULT_FETCH_COOLDOWN_MS;
    const nowMs = (options.now?.() ?? new Date()).getTime();
    const cacheKey = `${options.repoPath}\0${target.refKey}`;
    const lastFetched = options.lastFetchAtByRef?.get(cacheKey);
    if (
        cooldownMs > 0 &&
        lastFetched !== undefined &&
        nowMs - lastFetched < cooldownMs
    ) {
        log.debug(
            `Skipping git fetch for ${target.refKey} within cooldown (${nowMs - lastFetched}ms < ${cooldownMs}ms)`,
        );
        return;
    }

    try {
        await fetch(options.repoPath, {
            remote: target.remote,
            refspecs: [target.branch],
            signal: options.signal,
        });
        options.lastFetchAtByRef?.set(cacheKey, nowMs);
        log.info(`Fetched remote branch ${target.refKey} prior to provisioning bug ${options.bugId}`);
    } catch (err) {
        if (options.signal.aborted || (err instanceof GitError && err.kind === 'aborted')) {
            throw SessionError.aborted(
                `Session operation aborted for bug ${options.bugId}`,
                options.bugId,
            );
        }
        log.warn(
            `git fetch failed for startPoint '${options.startPoint}' (bug ${options.bugId}); continuing with local ref: ${String(err)}`,
        );
    }
}

/**
 * Creates the bug's Git worktree, links `/BugLog`, and registers the initial VS Code workspace folder.
 * Records created resources on `state` immediately so partial failures can roll back cleanly.
 */
export async function provisionBugWorktree(
    options: ProvisionBugWorktreeOptions,
    state: WorkspaceProvisionState,
): Promise<string> {
    const wtInfo = await options.withRepoLock(async () => {
        throwIfAborted(options.signal, options.bugId);
        await mkdir(options.worktreeRootDir, { recursive: true });
        await pruneWorktrees(options.repoPath).catch((pruneErr: unknown) => {
            log.debug(`pruneWorktrees before open failed: ${String(pruneErr)}`);
        });

        await syncRemoteStartPointBeforeWorktree(options);

        throwIfAborted(options.signal, options.bugId);
        const info = await addWorktree(options.repoPath, {
            path: options.worktreePath,
            branch: options.branchName,
            branchMode: 'reset',
            ...(options.startPoint !== undefined && { startPoint: options.startPoint }),
            signal: options.signal,
        });
        state.createdWorktreePath = info.path;

        throwIfAborted(options.signal, options.bugId);
        await ensureBugLogGitExcluded(options.repoPath);
        await linkBugLogToWorktree(options.repoPath, info.path);
        return info;
    });

    throwIfAborted(options.signal, options.bugId);
    await addWorkspaceFolder(options.workspaceFilePath, {
        path: wtInfo.path,
        name: formatWorkspaceFolderName(options.bugId),
    });
    state.addedWorkspacePath = wtInfo.path;
    return wtInfo.path;
}

/**
 * Updates the registered VS Code workspace folder title once the ZenTao bug title has been fetched.
 */
export async function updateWorkspaceFolderTitle(
    workspaceFilePath: string,
    worktreePath: string,
    bugId: BugId,
    detail: ZenTaoBugDetailData,
): Promise<void> {
    await addWorkspaceFolder(workspaceFilePath, {
        path: worktreePath,
        name: formatWorkspaceFolderName(bugId, detail),
    });
}

/**
 * Best-effort cleanup of partially provisioned workspace entries, worktrees, and temporary branches.
 */
export async function rollbackBugWorktree(
    options: {
        repoPath: string;
        workspaceFilePath: string;
        bugId: BugId;
        branchName: string;
        withRepoLock: RepoLockRunner;
    },
    state: WorkspaceProvisionState,
): Promise<void> {
    if (state.addedWorkspacePath !== undefined) {
        await removeWorkspaceFolder(options.workspaceFilePath, state.addedWorkspacePath).catch(
            (wsErr: unknown) => {
                log.warn(
                    `Rollback failed removing workspace entry for bug ${options.bugId}: ${String(wsErr)}`,
                );
            },
        );
    }

    if (state.createdWorktreePath !== undefined) {
        const wtPathToRemove = state.createdWorktreePath;
        await options.withRepoLock(async () => {
            await removeWorktree(options.repoPath, wtPathToRemove, {
                force: true,
            }).catch((wtErr: unknown) => {
                if (!(wtErr instanceof GitError && wtErr.kind === 'not_found')) {
                    log.warn(
                        `Rollback failed removing worktree for bug ${options.bugId}: ${String(wtErr)}`,
                    );
                }
            });
            await deleteBranch(options.repoPath, options.branchName, {
                force: true,
            }).catch(() => undefined);
        });
    }
}

/**
 * Tears down workspace registration, Git worktree, and temporary branch for a closing bug session.
 */
export async function teardownBugWorktree(options: TeardownBugWorktreeOptions): Promise<void> {
    if (options.worktreePath !== undefined) {
        await removeWorkspaceFolder(options.workspaceFilePath, options.worktreePath);
    }

    if (options.worktreePath === undefined && options.branchName === undefined) {
        return;
    }

    await options.withRepoLock(async () => {
        if (options.worktreePath !== undefined) {
            try {
                await removeWorktree(options.repoPath, options.worktreePath, {
                    force: true,
                });
            } catch (err) {
                if (err instanceof GitError && err.kind === 'not_found') {
                    await pruneWorktrees(options.repoPath);
                } else {
                    throw SessionError.fromError(err, {
                        bugId: options.bugId,
                        prefix: `Failed removing worktree for bug ${options.bugId}`,
                    });
                }
            }
        }

        if (options.branchName !== undefined) {
            try {
                await deleteBranch(options.repoPath, options.branchName, {
                    force: true,
                });
            } catch (err) {
                if (!(err instanceof GitError && err.kind === 'not_found')) {
                    throw SessionError.fromError(err, {
                        bugId: options.bugId,
                        prefix: `Failed deleting branch '${options.branchName}' for bug ${options.bugId}`,
                    });
                }
            }
        }
    });
}
