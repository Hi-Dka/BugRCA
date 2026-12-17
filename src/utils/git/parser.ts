import { GitError } from './error';
import { type GitStatusEntry, type GitWorktreeInfo } from './types';

interface MutableWorktreeDraft {
    path: string;
    head: string;
    branch: string | undefined;
    isDetached: boolean;
    isBare: boolean;
    isLocked: boolean;
    lockReason: string | undefined;
    isPrunable: boolean;
    prunableReason: string | undefined;
}

function createDraft(worktreePath: string): MutableWorktreeDraft {
    return {
        path: worktreePath,
        head: '',
        branch: undefined,
        isDetached: false,
        isBare: false,
        isLocked: false,
        lockReason: undefined,
        isPrunable: false,
        prunableReason: undefined,
    };
}

function finalizeDraft(draft: MutableWorktreeDraft): GitWorktreeInfo {
    const info: GitWorktreeInfo = {
        path: draft.path,
        head: draft.head,
        isDetached: draft.isDetached,
        isBare: draft.isBare,
        isLocked: draft.isLocked,
        isPrunable: draft.isPrunable,
    };
    if (draft.branch !== undefined) {
        info.branch = draft.branch;
    }
    if (draft.lockReason !== undefined) {
        info.lockReason = draft.lockReason;
    }
    if (draft.prunableReason !== undefined) {
        info.prunableReason = draft.prunableReason;
    }
    return info;
}

function normalizeBranchRef(ref: string): string {
    const prefix = 'refs/heads/';
    return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

/**
 * Parses raw `git worktree list --porcelain -z` output into structured {@link GitWorktreeInfo} entries.
 *
 * @param stdout - Raw NUL-delimited stdout emitted by `git worktree list --porcelain -z`.
 * @returns Array of parsed worktree descriptors.
 */
export function parseWorktreeList(stdout: string): GitWorktreeInfo[] {
    if (stdout.length === 0) {
        return [];
    }

    const tokens = stdout.split('\0');
    const results: GitWorktreeInfo[] = [];
    let current: MutableWorktreeDraft | undefined;

    const flush = (): void => {
        if (current !== undefined) {
            results.push(finalizeDraft(current));
            current = undefined;
        }
    };

    for (const token of tokens) {
        if (token.length === 0) {
            flush();
            continue;
        }

        if (token.startsWith('worktree ')) {
            flush();
            current = createDraft(token.slice('worktree '.length));
            continue;
        }

        if (current === undefined) {
            throw GitError.validation(`Unexpected git worktree porcelain token before 'worktree': ${token}`);
        }

        if (token.startsWith('HEAD ')) {
            current.head = token.slice('HEAD '.length);
        } else if (token.startsWith('branch ')) {
            current.branch = normalizeBranchRef(token.slice('branch '.length));
        } else if (token === 'detached') {
            current.isDetached = true;
        } else if (token === 'bare') {
            current.isBare = true;
        } else if (token === 'locked') {
            current.isLocked = true;
        } else if (token.startsWith('locked ')) {
            current.isLocked = true;
            const reason = token.slice('locked '.length);
            if (reason.length > 0) {
                current.lockReason = reason;
            }
        } else if (token === 'prunable') {
            current.isPrunable = true;
        } else if (token.startsWith('prunable ')) {
            current.isPrunable = true;
            const reason = token.slice('prunable '.length);
            if (reason.length > 0) {
                current.prunableReason = reason;
            }
        }
    }

    flush();
    return results;
}

/**
 * Parses raw `git status --porcelain=v1 -z` output into structured {@link GitStatusEntry} items.
 * Handles spaces, quotes, non-ASCII paths, and the reversed `to\0from\0` order for renames/copies.
 *
 * @param stdout - Raw NUL-delimited stdout emitted by `git status --porcelain=v1 -z` (must not be trimmed).
 * @returns Array of parsed status entries.
 */
export function parseGitStatus(stdout: string): GitStatusEntry[] {
    if (stdout.length === 0) {
        return [];
    }

    const tokens = stdout.split('\0');
    const entries: GitStatusEntry[] = [];

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === undefined || token.length === 0) {
            continue;
        }

        if (token.length < 4 || token[2] !== ' ') {
            throw GitError.validation(
                `Malformed git status porcelain entry: ${JSON.stringify(token)}`,
            );
        }

        const indexStatus = token[0]!;
        const worktreeStatus = token[1]!;
        const filePath = token.slice(3);

        const entry: GitStatusEntry = {
            indexStatus,
            worktreeStatus,
            path: filePath,
        };

        if (
            indexStatus === 'R' ||
            indexStatus === 'C' ||
            worktreeStatus === 'R' ||
            worktreeStatus === 'C'
        ) {
            const origPath = tokens[i + 1];
            if (origPath === undefined || origPath.length === 0) {
                throw GitError.validation(
                    `Missing original path for rename/copy git status entry: ${filePath}`,
                );
            }
            entry.originalPath = origPath;
            i += 1;
        }

        entries.push(entry);
    }

    return entries;
}
