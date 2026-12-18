import { type ExecFileException, execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { GitError } from './error';
import { parseGitStatus, parseWorktreeList } from './parser';
import {
    type AddWorktreeOptions,
    type DeleteBranchOptions,
    type GitCommandOptions,
    type GitExecOptions,
    type GitExecResult,
    type GitFetchOptions,
    type GitStatusEntry,
    type GitWorktreeInfo,
    type RemoveWorktreeOptions,
    type WorktreeBranchMode,
} from './types';

const DEFAULT_GIT_COMMAND = 'git';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const VALID_BRANCH_MODES = new Set<WorktreeBranchMode>(['reset', 'create', 'existing', 'detach']);

/**
 * Validates that a path parameter is a non-empty absolute filesystem path.
 */
function validateAbsolutePath(
    value: unknown,
    fieldName: string,
    context: { args?: readonly string[] | undefined; cwd?: string | undefined } = {},
): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw GitError.validation(`${fieldName} must be a non-empty string`, context);
    }
    if (!path.isAbsolute(value)) {
        throw GitError.validation(`${fieldName} must be an absolute path: ${value}`, context);
    }
    return value;
}

/**
 * Validates that a branch, ref, remote, or refspec argument is a non-empty string and
 * does not begin with `-` (preventing accidental CLI flag injection).
 */
function validateGitName(value: unknown, fieldName: string, cwd?: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw GitError.validation(`${fieldName} must be a non-empty string`, { cwd });
    }
    const trimmed = value.trim();
    if (trimmed.startsWith('-')) {
        throw GitError.validation(`${fieldName} must not start with '-': ${value}`, { cwd });
    }
    return trimmed;
}

function validatePositiveFiniteNumber(
    value: number | undefined,
    fallback: number,
    fieldName: string,
    context: { args?: readonly string[] | undefined; cwd?: string | undefined } = {},
): number {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw GitError.validation(`${fieldName} must be a positive finite number`, context);
    }
    return value;
}

function resolveCommand(command: string | undefined, cwd: string, args: readonly string[]): string {
    if (command === undefined) {
        return DEFAULT_GIT_COMMAND;
    }
    const trimmed = command.trim();
    if (trimmed.length === 0) {
        throw GitError.validation('command must be a non-empty string', { args, cwd });
    }
    return trimmed;
}

function buildExecOptions(cwd: string, options?: GitCommandOptions): GitExecOptions {
    const execOptions: GitExecOptions = { cwd };
    if (options?.command !== undefined) execOptions.command = options.command;
    if (options?.timeoutMs !== undefined) execOptions.timeoutMs = options.timeoutMs;
    if (options?.signal !== undefined) execOptions.signal = options.signal;
    if (options?.env !== undefined) execOptions.env = options.env;
    if (options?.maxBufferBytes !== undefined) execOptions.maxBufferBytes = options.maxBufferBytes;
    return execOptions;
}

function buildSubprocessEnv(
    overrides: Readonly<Record<string, string | undefined>> | undefined,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
    };
    if (overrides) {
        for (const [key, value] of Object.entries(overrides)) {
            if (value === undefined) {
                delete env[key];
            } else {
                env[key] = value;
            }
        }
    }
    return env;
}

async function assertDirectoryExists(cwd: string, args: readonly string[]): Promise<void> {
    try {
        const info = await stat(cwd);
        if (!info.isDirectory()) {
            throw GitError.validation(`Working directory is not a directory: ${cwd}`, {
                args,
                cwd,
            });
        }
    } catch (err) {
        if (err instanceof GitError) {
            throw err;
        }
        throw GitError.validation(`Working directory does not exist: ${cwd}`, { args, cwd });
    }
}

/**
 * Executes a `git` command directly via `child_process.execFile` without spawning a shell.
 * Injects `GIT_TERMINAL_PROMPT=0` and `LC_ALL=C` by default and enforces timeout and abort controls.
 *
 * @param args - Non-empty list of CLI arguments passed to `git`.
 * @param options - Execution options including required absolute `cwd`, optional timeout, and abort signal.
 * @returns Captured `stdout`, `stderr`, and exit code `0`.
 */
export async function execGit(
    args: readonly string[],
    options: GitExecOptions,
): Promise<GitExecResult> {
    if (!Array.isArray(args) || args.length === 0) {
        throw GitError.validation('args must be a non-empty string array', {
            cwd: options?.cwd,
        });
    }
    for (let i = 0; i < args.length; i++) {
        if (typeof args[i] !== 'string') {
            throw GitError.validation(`args[${i}] must be a string`, {
                args,
                cwd: options?.cwd,
            });
        }
    }
    if ((args[0]?.trim().length ?? 0) === 0) {
        throw GitError.validation('args[0] must be a non-empty subcommand', {
            args,
            cwd: options?.cwd,
        });
    }

    const cwd = validateAbsolutePath(options?.cwd, 'cwd', { args });
    const command = resolveCommand(options.command, cwd, args);
    const timeoutMs = validatePositiveFiniteNumber(
        options.timeoutMs,
        DEFAULT_TIMEOUT_MS,
        'timeoutMs',
        { args, cwd },
    );
    const maxBuffer = validatePositiveFiniteNumber(
        options.maxBufferBytes,
        DEFAULT_MAX_BUFFER_BYTES,
        'maxBufferBytes',
        { args, cwd },
    );

    if (options.signal?.aborted) {
        throw GitError.aborted(args, cwd);
    }

    await assertDirectoryExists(cwd, args);

    if (options.signal?.aborted) {
        throw GitError.aborted(args, cwd);
    }

    const env = buildSubprocessEnv(options.env);
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = (): void => {
        controller.abort(options.signal?.reason);
    };

    if (options.signal) {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    timer.unref?.();

    return new Promise<GitExecResult>((resolve, reject) => {
        execFile(
            command,
            [...args],
            {
                cwd,
                env,
                maxBuffer,
                signal: controller.signal,
            },
            (err, stdout, stderr) => {
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', onExternalAbort);

                if (timedOut) {
                    reject(GitError.timeout(args, cwd, timeoutMs, stderr, err));
                    return;
                }

                if (options.signal?.aborted) {
                    reject(GitError.aborted(args, cwd, stderr, err));
                    return;
                }

                if (!err) {
                    resolve({ stdout, stderr, exitCode: 0 });
                    return;
                }

                const execErr = err as ExecFileException;
                if (typeof execErr.code === 'number') {
                    reject(
                        GitError.fromExecFailure({
                            exitCode: execErr.code,
                            stderr,
                            args,
                            cwd,
                            rawError: err,
                        }),
                    );
                    return;
                }

                if (execErr.killed || execErr.signal) {
                    reject(
                        GitError.fromExecFailure({
                            exitCode: undefined,
                            stderr,
                            args,
                            cwd,
                            rawError: err,
                        }),
                    );
                    return;
                }

                reject(GitError.spawn(command, args, cwd, err));
            },
        );
    });
}

/**
 * Checks whether `cwd` resides inside a Git repository (working tree or bare repository).
 *
 * @param cwd - Absolute directory path to inspect.
 * @param options - Optional Git command execution settings.
 * @returns `true` if `cwd` belongs to a Git repository, or `false` if outside any Git repository.
 */
export async function isGitRepo(
    cwd: string,
    options?: GitCommandOptions,
): Promise<boolean> {
    try {
        await execGit(['rev-parse', '--git-dir'], buildExecOptions(cwd, options));
        return true;
    } catch (err) {
        if (err instanceof GitError && err.kind === 'not_git_repo') {
            return false;
        }
        throw err;
    }
}

/**
 * Resolves the top-level working tree directory containing `cwd`.
 *
 * @param cwd - Absolute path inside a Git working tree.
 * @param options - Optional Git command execution settings.
 * @returns Resolved absolute root path of the current working tree (or linked worktree).
 */
export async function getRepoRoot(
    cwd: string,
    options?: GitCommandOptions,
): Promise<string> {
    const res = await execGit(['rev-parse', '--show-toplevel'], buildExecOptions(cwd, options));
    return path.resolve(res.stdout.trim());
}

/**
 * Resolves the shared common `.git` directory for `cwd` (consistent across main and linked worktrees).
 *
 * @param cwd - Absolute path inside a Git repository or linked worktree.
 * @param options - Optional Git command execution settings.
 * @returns Resolved absolute path to the shared `.git` directory.
 */
export async function getCommonDir(
    cwd: string,
    options?: GitCommandOptions,
): Promise<string> {
    const res = await execGit(['rev-parse', '--git-common-dir'], buildExecOptions(cwd, options));
    return path.resolve(cwd, res.stdout.trim());
}

/**
 * Returns the short name of the currently checked-out branch, or `undefined` when in detached `HEAD` state.
 *
 * @param cwd - Absolute path inside a Git working tree.
 * @param options - Optional Git command execution settings.
 * @returns Active branch name, or `undefined` when `HEAD` is detached.
 */
export async function getCurrentBranch(
    cwd: string,
    options?: GitCommandOptions,
): Promise<string | undefined> {
    try {
        const res = await execGit(
            ['symbolic-ref', '--quiet', '--short', 'HEAD'],
            buildExecOptions(cwd, options),
        );
        const branch = res.stdout.trim();
        return branch.length > 0 ? branch : undefined;
    } catch (err) {
        if (
            err instanceof GitError &&
            err.kind === 'command_failed' &&
            err.exitCode === 1 &&
            (err.stderr?.trim().length ?? 0) === 0
        ) {
            return undefined;
        }
        throw err;
    }
}

/**
 * Returns the commit SHA at `HEAD`.
 *
 * @param cwd - Absolute path inside a Git repository.
 * @param options - Optional Git command execution settings.
 * @returns Full commit SHA string for `HEAD`.
 */
export async function getHeadCommit(
    cwd: string,
    options?: GitCommandOptions,
): Promise<string> {
    const res = await execGit(['rev-parse', '--verify', 'HEAD'], buildExecOptions(cwd, options));
    return res.stdout.trim();
}

/**
 * Resolves a Git reference (branch, tag, SHA, or `HEAD`) to its commit SHA.
 *
 * @param cwd - Absolute path inside a Git repository.
 * @param ref - Git revision or ref name to resolve.
 * @param options - Optional Git command execution settings.
 * @returns Resolved commit SHA, or `undefined` if `ref` does not exist.
 */
export async function resolveRef(
    cwd: string,
    ref: string,
    options?: GitCommandOptions,
): Promise<string | undefined> {
    const validRef = validateGitName(ref, 'ref', cwd);
    try {
        const res = await execGit(
            ['rev-parse', '--verify', `${validRef}^{commit}`],
            buildExecOptions(cwd, options),
        );
        return res.stdout.trim();
    } catch (err) {
        if (err instanceof GitError && err.kind === 'not_found') {
            return undefined;
        }
        throw err;
    }
}

/**
 * Retrieves machine-readable working tree status entries using `git status --porcelain=v1 -z`.
 *
 * @param cwd - Absolute path inside a Git working tree.
 * @param options - Optional Git command execution settings.
 * @returns Parsed list of status entries (empty when working tree is clean).
 */
export async function getStatus(
    cwd: string,
    options?: GitCommandOptions,
): Promise<GitStatusEntry[]> {
    const res = await execGit(
        ['status', '--porcelain=v1', '-z'],
        buildExecOptions(cwd, options),
    );
    return parseGitStatus(res.stdout);
}

/**
 * Lists configured Git remote names in `cwd`.
 */
export async function listRemotes(
    cwd: string,
    options?: GitCommandOptions,
): Promise<string[]> {
    const res = await execGit(['remote'], buildExecOptions(cwd, options));
    return res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

/**
 * Fetches remote references without modifying the foreground working tree, index, or `HEAD`.
 *
 * @param cwd - Absolute path inside a Git repository.
 * @param options - Optional fetch configuration (`remote`, `refspecs`, `prune`, `tags`, timeout/signal).
 */
export async function fetch(cwd: string, options: GitFetchOptions = {}): Promise<void> {
    const args: string[] = ['fetch'];

    if (options.prune) {
        args.push('--prune');
    }
    if (options.tags) {
        args.push('--tags');
    }

    const hasRefspecs = options.refspecs !== undefined && options.refspecs.length > 0;
    if (hasRefspecs && options.remote === undefined) {
        throw GitError.validation('remote is required when refspecs are provided', { cwd });
    }

    if (options.remote !== undefined) {
        args.push(validateGitName(options.remote, 'remote', cwd));
    }

    if (options.refspecs) {
        for (let i = 0; i < options.refspecs.length; i++) {
            args.push(validateGitName(options.refspecs[i], `refspecs[${i}]`, cwd));
        }
    }

    await execGit(args, buildExecOptions(cwd, options));
}

async function resolveCanonicalPath(target: string): Promise<string> {
    try {
        return await realpath(target);
    } catch {
        return path.resolve(target);
    }
}

function buildAddWorktreeArgs(cwd: string, targetPath: string, options: AddWorktreeOptions): string[] {
    let mode: WorktreeBranchMode;
    if (options.branchMode !== undefined) {
        if (!VALID_BRANCH_MODES.has(options.branchMode)) {
            throw GitError.validation(`Invalid branchMode: ${String(options.branchMode)}`, { cwd });
        }
        mode = options.branchMode;
    } else if (options.branch !== undefined) {
        mode = 'reset';
    } else {
        throw GitError.validation('branch is required unless branchMode is "detach"', { cwd });
    }

    if (mode === 'detach') {
        if (options.branch !== undefined) {
            throw GitError.validation('branch cannot be specified when branchMode is "detach"', {
                cwd,
            });
        }
        const args = ['worktree', 'add', '--detach', targetPath];
        if (options.startPoint !== undefined) {
            args.push(validateGitName(options.startPoint, 'startPoint', cwd));
        }
        return args;
    }

    const branch = validateGitName(options.branch, 'branch', cwd);

    if (mode === 'existing') {
        if (options.startPoint !== undefined) {
            throw GitError.validation('startPoint cannot be specified when branchMode is "existing"', {
                cwd,
            });
        }
        return ['worktree', 'add', targetPath, branch];
    }

    const branchFlag = mode === 'create' ? '-b' : '-B';
    const args = ['worktree', 'add', branchFlag, branch, targetPath];
    if (options.startPoint !== undefined) {
        args.push(validateGitName(options.startPoint, 'startPoint', cwd));
    }
    return args;
}

/**
 * Lists all registered worktrees (main and linked) using `git worktree list --porcelain -z`.
 *
 * @param cwd - Absolute path inside a Git repository or any of its worktrees.
 * @param options - Optional Git command execution settings.
 * @returns Array of parsed {@link GitWorktreeInfo} descriptors.
 */
export async function listWorktrees(
    cwd: string,
    options?: GitCommandOptions,
): Promise<GitWorktreeInfo[]> {
    const res = await execGit(
        ['worktree', 'list', '--porcelain', '-z'],
        buildExecOptions(cwd, options),
    );
    return parseWorktreeList(res.stdout);
}

/**
 * Creates an isolated Git worktree at `options.path` without altering the foreground `HEAD`,
 * index, or uncommitted working tree files.
 *
 * Defaults `branchMode` to `'reset'` (`-B`), resetting an existing unattached branch to
 * `startPoint` while rejecting branches currently checked out in the foreground or another worktree.
 *
 * @param cwd - Absolute path inside the repository (or any existing worktree).
 * @param options - Worktree destination path, branch settings, and optional `startPoint`.
 * @returns The created {@link GitWorktreeInfo} entry.
 */
export async function addWorktree(
    cwd: string,
    options: AddWorktreeOptions,
): Promise<GitWorktreeInfo> {
    const validatedPath = validateAbsolutePath(options?.path, 'path', { cwd });
    const targetPath = path.resolve(validatedPath);
    const args = buildAddWorktreeArgs(cwd, targetPath, options);

    await execGit(args, buildExecOptions(cwd, options));

    const canonicalTarget = await resolveCanonicalPath(targetPath);
    const worktrees = await listWorktrees(cwd, options);
    const created = await findWorktreeByPath(worktrees, targetPath, canonicalTarget);
    if (!created) {
        throw new GitError(`Created worktree at '${targetPath}' was not found in worktree list`, {
            kind: 'command_failed',
            args,
            cwd,
        });
    }
    return created;
}

async function findWorktreeByPath(
    worktrees: readonly GitWorktreeInfo[],
    resolvedTarget: string,
    canonicalTarget: string,
): Promise<GitWorktreeInfo | undefined> {
    for (const wt of worktrees) {
        if (path.resolve(wt.path) === resolvedTarget) {
            return wt;
        }
        const canonicalWt = await resolveCanonicalPath(wt.path);
        if (canonicalWt === canonicalTarget) {
            return wt;
        }
    }
    return undefined;
}

/**
 * Removes a linked worktree directory and its Git registration while preserving the
 * branch checked out in that worktree.
 *
 * @remarks
 * Passing `{ force: true }` permanently discards uncommitted modifications and untracked
 * files inside `worktreePath` (such as temporary agent build artifacts). Callers that need
 * to retain edits made inside the worktree must commit them—or inspect state via
 * {@link getStatus}—before removing the worktree.
 *
 * @param cwd - Absolute path inside the repository (or main worktree).
 * @param worktreePath - Absolute path of the linked worktree to remove.
 * @param options - Removal options (`force` to remove dirty worktrees, plus timeout/signal).
 */
export async function removeWorktree(
    cwd: string,
    worktreePath: string,
    options: RemoveWorktreeOptions = {},
): Promise<void> {
    const validatedPath = validateAbsolutePath(worktreePath, 'worktreePath', { cwd });
    const targetPath = await resolveCanonicalPath(path.resolve(validatedPath));

    const args = ['worktree', 'remove'];
    if (options.force) {
        args.push('--force');
    }
    args.push(targetPath);

    await execGit(args, buildExecOptions(cwd, options));
}

/**
 * Prunes stale worktree registration metadata (for example when a worktree directory was
 * removed externally outside Git).
 *
 * @param cwd - Absolute path inside the repository.
 * @param options - Optional Git command execution settings.
 */
export async function pruneWorktrees(
    cwd: string,
    options?: GitCommandOptions,
): Promise<void> {
    await execGit(['worktree', 'prune'], buildExecOptions(cwd, options));
}

/**
 * Explicitly deletes a local branch (useful when cleaning up temporary branches after
 * worktree removal, since {@link removeWorktree} preserves branches by default).
 *
 * @param cwd - Absolute path inside the repository.
 * @param branch - Local branch name to delete.
 * @param options - Deletion options (`force` uses `-D` for unmerged branches instead of `-d`).
 */
export async function deleteBranch(
    cwd: string,
    branch: string,
    options: DeleteBranchOptions = {},
): Promise<void> {
    const validBranch = validateGitName(branch, 'branch', cwd);
    const flag = options.force ? '-D' : '-d';
    await execGit(['branch', flag, validBranch], buildExecOptions(cwd, options));
}
