/**
 * Standardized classification of Git execution and validation failures.
 */
export type GitErrorKind =
    | 'validation'
    | 'spawn'
    | 'timeout'
    | 'aborted'
    | 'not_git_repo'
    | 'branch_checked_out'
    | 'branch_exists'
    | 'worktree_exists'
    | 'not_found'
    | 'command_failed';

/**
 * Shared subprocess execution controls accepted by Git utility functions.
 */
export interface GitCommandOptions {
    /** Optional executable override (defaults to `'git'`). */
    command?: string | undefined;
    /** Maximum command execution time in milliseconds before terminating the subprocess. */
    timeoutMs?: number | undefined;
    /** Optional abort signal to cancel an in-progress Git subprocess. */
    signal?: AbortSignal | undefined;
    /** Additional or overridden environment variables passed to the Git subprocess. */
    env?: Readonly<Record<string, string | undefined>> | undefined;
    /** Maximum stdout/stderr buffer size in bytes allowed for `execFile`. */
    maxBufferBytes?: number | undefined;
}

/**
 * Options for running an arbitrary Git command with {@link execGit}.
 */
export interface GitExecOptions extends GitCommandOptions {
    /** Absolute path to the working directory where `git` executes. */
    cwd: string;
}

/**
 * Result returned by {@link execGit} when a Git command exits with code `0`.
 */
export interface GitExecResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

/**
 * Options for non-disruptive remote fetching with {@link fetch}.
 */
export interface GitFetchOptions extends GitCommandOptions {
    /** Remote name (or URL) to fetch from. */
    remote?: string | undefined;
    /** Optional refspecs to fetch from the remote. */
    refspecs?: readonly string[] | undefined;
    /** Remove stale remote-tracking references (`--prune`). */
    prune?: boolean | undefined;
    /** Fetch all tags from the remote (`--tags`). */
    tags?: boolean | undefined;
}

/**
 * Working tree file status parsed from `git status --porcelain=v1 -z`.
 */
export interface GitStatusEntry {
    /** Single-character index status code (e.g. `'M'`, `'A'`, `'D'`, `'R'`, `'?'`, `' '`). */
    indexStatus: string;
    /** Single-character worktree status code (e.g. `'M'`, `'D'`, `'?'`, `' '`). */
    worktreeStatus: string;
    /** Repository-relative path (current/destination path for renames and copies). */
    path: string;
    /** Original path before rename (`R`) or copy (`C`), if applicable. */
    originalPath?: string;
}

/**
 * Worktree metadata parsed from `git worktree list --porcelain -z`.
 */
export interface GitWorktreeInfo {
    /** Filesystem path of the worktree directory. */
    path: string;
    /** Commit SHA checked out at `HEAD` in this worktree (empty for unborn/bare edge cases). */
    head: string;
    /** Attached local branch name with `refs/heads/` stripped, when not detached/bare. */
    branch?: string;
    /** Whether the worktree is in detached `HEAD` state. */
    isDetached: boolean;
    /** Whether this entry is the main bare repository. */
    isBare: boolean;
    /** Whether this worktree is locked against pruning/removal. */
    isLocked: boolean;
    /** Optional lock reason reported by Git. */
    lockReason?: string;
    /** Whether Git considers this worktree prunable (e.g. directory missing). */
    isPrunable: boolean;
    /** Optional prunable reason reported by Git. */
    prunableReason?: string;
}

/**
 * Branch handling strategy when creating a new worktree with {@link addWorktree}.
 *
 * - `'reset'` (default when `branch` is provided): `-B <branch>`, force-resetting an unused existing branch.
 * - `'create'`: `-b <branch>`, failing with `branch_exists` if the branch already exists.
 * - `'existing'`: checks out an already existing local branch.
 * - `'detach'`: `--detach`, checking out a detached `HEAD` without creating a branch.
 */
export type WorktreeBranchMode = 'reset' | 'create' | 'existing' | 'detach';

/**
 * Options for creating an isolated Git worktree with {@link addWorktree}.
 */
export interface AddWorktreeOptions extends GitCommandOptions {
    /** Absolute destination filesystem path for the new worktree directory. */
    path: string;
    /** Target branch name (required unless `branchMode` is `'detach'`). */
    branch?: string | undefined;
    /** Branch mode used during creation (defaults to `'reset'` when `branch` is supplied). */
    branchMode?: WorktreeBranchMode | undefined;
    /** Starting commit, branch, tag, or remote ref (defaults to current `HEAD`). */
    startPoint?: string | undefined;
}

/**
 * Options for removing a linked worktree with {@link removeWorktree}.
 */
export interface RemoveWorktreeOptions extends GitCommandOptions {
    /** Force removal even when the worktree has uncommitted or untracked changes. */
    force?: boolean | undefined;
}

/**
 * Options for deleting a local branch with {@link deleteBranch}.
 */
export interface DeleteBranchOptions extends GitCommandOptions {
    /** Force deletion (`-D`) even if the branch is not fully merged. */
    force?: boolean | undefined;
}
