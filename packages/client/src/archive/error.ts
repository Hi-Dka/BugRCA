import { type ArchiveErrorKind } from './types';

export interface ArchiveErrorOptions {
    kind?: ArchiveErrorKind | undefined;
    command?: string | undefined;
    args?: readonly string[] | undefined;
    exitCode?: number | undefined;
    stderr?: string | undefined;
    rawError?: unknown;
}

/**
 * Standardized error raised during archive format detection, path validation,
 * extraction subprocess execution, or `logcat` consolidation.
 */
export class ArchiveError extends Error {
    public readonly kind: ArchiveErrorKind;
    public readonly command: string | undefined;
    public readonly args: readonly string[] | undefined;
    public readonly exitCode: number | undefined;
    public readonly stderr: string | undefined;
    public readonly rawError: unknown;

    constructor(message: string, options: ArchiveErrorOptions = {}) {
        super(message, options.rawError !== undefined ? { cause: options.rawError } : undefined);
        this.name = 'ArchiveError';
        this.kind = options.kind ?? 'command_failed';
        this.command = options.command;
        this.args = options.args ? [...options.args] : undefined;
        this.exitCode = options.exitCode;
        this.stderr = options.stderr;
        this.rawError = options.rawError;
    }

    static validation(message: string): ArchiveError {
        return new ArchiveError(message, { kind: 'validation' });
    }

    static unsupportedFormat(filePath: string): ArchiveError {
        return new ArchiveError(`Unsupported archive format for '${filePath}'`, {
            kind: 'unsupported_format',
        });
    }

    static unsafePath(message: string): ArchiveError {
        return new ArchiveError(message, { kind: 'unsafe_path' });
    }

    static aborted(message = 'Archive operation aborted'): ArchiveError {
        return new ArchiveError(message, { kind: 'aborted' });
    }

    static timeout(
        command: string,
        args: readonly string[],
        timeoutMs: number,
        stderr?: string,
        rawError?: unknown,
    ): ArchiveError {
        const trimmed = stderr?.trim();
        const suffix = trimmed ? ` (${trimmed})` : '';
        return new ArchiveError(
            `Archive command '${command} ${args.join(' ')}' timed out after ${timeoutMs}ms${suffix}`,
            {
                kind: 'timeout',
                command,
                args,
                stderr,
                rawError,
            },
        );
    }

    static spawn(
        command: string,
        args: readonly string[],
        rawError: unknown,
    ): ArchiveError {
        const detail = rawError instanceof Error ? rawError.message : String(rawError);
        return new ArchiveError(
            `Failed to spawn '${command}' for '${command} ${args.join(' ')}': ${detail}`,
            {
                kind: 'spawn',
                command,
                args,
                rawError,
            },
        );
    }

    static commandFailed(
        command: string,
        args: readonly string[],
        exitCode: number | undefined,
        stderr: string,
        rawError?: unknown,
    ): ArchiveError {
        const trimmed = stderr.trim();
        const exitDesc = exitCode !== undefined ? `exit code ${exitCode}` : 'unexpected termination';
        const suffix = trimmed ? `: ${trimmed}` : '';
        return new ArchiveError(`${command} failed (${exitDesc})${suffix}`, {
            kind: 'command_failed',
            command,
            args,
            exitCode,
            stderr,
            rawError,
        });
    }
}
