import { type GitErrorKind } from './types';

export interface GitErrorOptions {
    kind?: GitErrorKind | undefined;
    exitCode?: number | undefined;
    args?: readonly string[] | undefined;
    cwd?: string | undefined;
    stderr?: string | undefined;
    rawError?: unknown;
}

export interface GitExecFailureInput {
    exitCode: number | undefined;
    stderr: string;
    args: readonly string[];
    cwd: string;
    rawError?: unknown;
}

const NOT_GIT_REPO_PATTERNS = [
    /not a git repository/i,
    /this operation must be run in a work tree/i,
];

const BRANCH_CHECKED_OUT_PATTERNS = [
    /is already checked out at/i,
    /already used by worktree/i,
    /cannot delete branch ['"].*['"] used by worktree/i,
    /cannot delete the branch ['"].*['"] which you are currently on/i,
];

const BRANCH_EXISTS_PATTERNS = [/a branch named ['"].*['"] already exists/i];

const WORKTREE_EXISTS_PATTERNS = [
    /is a missing but already registered worktree/i,
    /already a working tree/i,
    /is not empty/i,
];

const NOT_FOUND_PATTERNS = [
    /needed a single revision/i,
    /not a valid object name/i,
    /unknown revision/i,
    /not a valid ref/i,
    /is not a working tree/i,
    /branch ['"].*['"] not found/i,
    /does not appear to be a git repository/i,
    /pathspec ['"].*['"] did not match/i,
    /invalid reference:/i,
    /could not resolve/i,
];

/**
 * Classifies `LC_ALL=C` Git stderr output into a standardized {@link GitErrorKind}.
 *
 * @param stderr - Raw standard error output emitted by the Git process.
 * @param args - Argument list passed to `git`, used to disambiguate subcommand errors.
 * @returns Matched {@link GitErrorKind}, defaulting to `'command_failed'`.
 */
export function classifyGitStderr(stderr: string, args?: readonly string[]): GitErrorKind {
    if (NOT_GIT_REPO_PATTERNS.some((pattern) => pattern.test(stderr))) {
        return 'not_git_repo';
    }
    if (BRANCH_CHECKED_OUT_PATTERNS.some((pattern) => pattern.test(stderr))) {
        return 'branch_checked_out';
    }
    if (BRANCH_EXISTS_PATTERNS.some((pattern) => pattern.test(stderr))) {
        return 'branch_exists';
    }
    if (
        WORKTREE_EXISTS_PATTERNS.some((pattern) => pattern.test(stderr)) ||
        (args?.[0] === 'worktree' && /already exists/i.test(stderr))
    ) {
        return 'worktree_exists';
    }
    if (NOT_FOUND_PATTERNS.some((pattern) => pattern.test(stderr))) {
        return 'not_found';
    }
    return 'command_failed';
}

function formatGitCommand(args: readonly string[] | undefined): string {
    return args && args.length > 0 ? `git ${args.join(' ')}` : 'git';
}

/**
 * Standardized error raised by Git utility operations, carrying failure kind, exit status,
 * executed arguments, working directory, and diagnostic stderr.
 */
export class GitError extends Error {
    public readonly kind: GitErrorKind;
    public readonly exitCode: number | undefined;
    public readonly args: readonly string[] | undefined;
    public readonly cwd: string | undefined;
    public readonly stderr: string | undefined;
    public readonly rawError: unknown;

    constructor(message: string, options: GitErrorOptions = {}) {
        super(message, options.rawError !== undefined ? { cause: options.rawError } : undefined);
        this.name = 'GitError';
        this.kind = options.kind ?? 'command_failed';
        this.exitCode = options.exitCode;
        this.args = options.args ? [...options.args] : undefined;
        this.cwd = options.cwd;
        this.stderr = options.stderr;
        this.rawError = options.rawError;
    }

    /**
     * Creates a validation error for invalid caller inputs (`kind: 'validation'`).
     */
    static validation(
        message: string,
        context: { args?: readonly string[] | undefined; cwd?: string | undefined } = {},
    ): GitError {
        return new GitError(message, {
            kind: 'validation',
            args: context.args,
            cwd: context.cwd,
        });
    }

    /**
     * Creates a subprocess spawn error (`kind: 'spawn'`).
     */
    static spawn(
        command: string,
        args: readonly string[],
        cwd: string,
        rawError: unknown,
    ): GitError {
        const detail = rawError instanceof Error ? rawError.message : String(rawError);
        return new GitError(`Failed to spawn '${command}' for '${formatGitCommand(args)}': ${detail}`, {
            kind: 'spawn',
            args,
            cwd,
            rawError,
        });
    }

    /**
     * Creates a command timeout error (`kind: 'timeout'`).
     */
    static timeout(
        args: readonly string[],
        cwd: string,
        timeoutMs: number,
        stderr?: string,
        rawError?: unknown,
    ): GitError {
        const trimmed = stderr?.trim();
        const suffix = trimmed ? ` (${trimmed})` : '';
        return new GitError(
            `Git command '${formatGitCommand(args)}' timed out after ${timeoutMs}ms${suffix}`,
            {
                kind: 'timeout',
                args,
                cwd,
                stderr,
                rawError,
            },
        );
    }

    /**
     * Creates an abort/cancellation error (`kind: 'aborted'`).
     */
    static aborted(
        args: readonly string[],
        cwd: string,
        stderr?: string,
        rawError?: unknown,
    ): GitError {
        return new GitError(`Git command '${formatGitCommand(args)}' was aborted`, {
            kind: 'aborted',
            args,
            cwd,
            stderr,
            rawError,
        });
    }

    /**
     * Normalizes a non-zero Git process exit into a classified {@link GitError}.
     */
    static fromExecFailure(input: GitExecFailureInput): GitError {
        const kind = classifyGitStderr(input.stderr, input.args);
        const trimmedStderr = input.stderr.trim();
        const exitDetail =
            input.exitCode !== undefined ? `exit code ${input.exitCode}` : 'unexpected termination';
        const message =
            trimmedStderr.length > 0
                ? `${formatGitCommand(input.args)} failed (${exitDetail}): ${trimmedStderr}`
                : `${formatGitCommand(input.args)} failed (${exitDetail})`;

        return new GitError(message, {
            kind,
            exitCode: input.exitCode,
            args: input.args,
            cwd: input.cwd,
            stderr: input.stderr,
            rawError: input.rawError,
        });
    }
}
