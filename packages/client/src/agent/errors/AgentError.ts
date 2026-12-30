import { RequestError } from '@agentclientprotocol/sdk';
import { isRecord } from '@bugrca/shared';

export type AgentErrorKind =
    | 'validation'
    | 'spawn'
    | 'timeout'
    | 'process_exit'
    | 'protocol'
    | 'capability'
    | 'state'
    | 'unknown';

/**
 * Structured metadata options accepted when constructing an `AgentError`.
 */
export interface AgentErrorOptions {
    kind?: AgentErrorKind | undefined;
    code?: string | number | undefined;
    data?: unknown;
    rawError?: unknown;
}

const SPAWN_ERRNO_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR']);

/**
 * Extracts the `code` field from a plain error property record (only non-empty strings or finite numbers are accepted, e.g. the system code `ENOENT` or a JSON-RPC error code).
 *
 * @param err - Error payload already confirmed to be a key-value record.
 * @returns The extracted code (string or number), or `undefined` when there is no valid code.
 */
function extractErrorCode(err: Record<string, unknown>): string | number | undefined {
    const rawCode = err['code'];
    if (typeof rawCode === 'string' && rawCode.length > 0) {
        return rawCode;
    }
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
        return rawCode;
    }
    return undefined;
}

/**
 * Prepends a context prefix to an error message; returns the message unchanged if it already starts with that prefix.
 *
 * @param prefix - Optional context prefix text.
 * @param message - Original error message.
 * @returns The formatted diagnostic message.
 */
function buildDiagnosticMessage(prefix: string | undefined, message: string): string {
    if (!prefix) {
        return message;
    }
    return message.startsWith(prefix) ? message : `${prefix}: ${message}`;
}

/**
 * Standardized error class of the ACP agent module, covering config validation, subprocess start/stop, missing capabilities, invalid state, timeouts, and JSON-RPC protocol failures.
 */
export class AgentError extends Error {
    public readonly kind: AgentErrorKind;
    public readonly code: string | number | undefined;
    public readonly data: unknown;
    public readonly rawError: unknown;

    /**
     * Constructs an `AgentError` and records the error kind, code, extra data, and the original `cause`.
     *
     * @param message - Human-readable error description.
     * @param options - Optional error metadata: `kind` (defaults to `'unknown'`), `code`, extra `data`, and the original `rawError`.
     */
    constructor(message: string, options: AgentErrorOptions = {}) {
        super(message, options.rawError !== undefined ? { cause: options.rawError } : undefined);
        this.name = 'AgentError';
        this.kind = options.kind ?? 'unknown';
        this.code = options.code;
        this.data = options.data;
        this.rawError = options.rawError;
    }

    /**
     * Creates an `AgentError` for a parameter or config validation failure (`kind: 'validation'`, `code: 'VALIDATION_ERROR'`).
     *
     * @param message - Reason the validation failed.
     * @returns The corresponding `AgentError`.
     */
    static validation(message: string): AgentError {
        return new AgentError(message, { kind: 'validation', code: 'VALIDATION_ERROR' });
    }

    /**
     * Creates an `AgentError` for a protocol capability the agent does not support (`kind: 'capability'`, `code: 'UNSUPPORTED_CAPABILITY'`).
     *
     * @param message - Description of the missing capability.
     * @returns The corresponding `AgentError`.
     */
    static capability(message: string): AgentError {
        return new AgentError(message, { kind: 'capability', code: 'UNSUPPORTED_CAPABILITY' });
    }

    /**
     * Creates an `AgentError` for a client or session in an invalid state (`kind: 'state'`, `code: 'INVALID_STATE'`).
     *
     * @param message - Description of the invalid state.
     * @returns The corresponding `AgentError`.
     */
    static state(message: string): AgentError {
        return new AgentError(message, { kind: 'state', code: 'INVALID_STATE' });
    }

    /**
     * Creates an `AgentError` for an operation timeout (`kind: 'timeout'`, `code: 'TIMEOUT'`).
     *
     * @param operation - Name of the operation or request method that timed out.
     * @param timeoutMs - Timeout threshold in milliseconds.
     * @returns The corresponding `AgentError`.
     */
    static timeout(operation: string, timeoutMs: number): AgentError {
        return new AgentError(`${operation} timed out after ${timeoutMs}ms`, {
            kind: 'timeout',
            code: 'TIMEOUT',
        });
    }

    /**
     * Builds a `process_exit` `AgentError` from the exit code, termination signal, and trailing stderr output of an unexpectedly exited subprocess.
     *
     * @param command - Name of the executable that exited.
     * @param code - Process exit code (may be `null` when terminated by a signal).
     * @param signal - Signal that terminated the process (`null` on a normal exit code).
     * @param stderrTail - Optional tail of the subprocess stderr, to help diagnose the exit.
     * @returns The corresponding `AgentError`.
     */
    static processExit(
        command: string,
        code: number | null,
        signal: NodeJS.Signals | null,
        stderrTail?: string,
    ): AgentError {
        const exitDetail =
            signal !== null
                ? `signal ${signal}`
                : `exit code ${code !== null ? String(code) : 'unknown'}`;
        const suffix = stderrTail && stderrTail.trim().length > 0 ? ` (${stderrTail.trim()})` : '';
        return new AgentError(`Agent process '${command}' exited unexpectedly with ${exitDetail}${suffix}`, {
            kind: 'process_exit',
            code: code ?? signal ?? 'PROCESS_EXIT',
            data: { command, exitCode: code, signal, ...(stderrTail ? { stderr: stderrTail } : {}) },
        });
    }

    /**
     * Normalizes any unknown error (`AgentError`, ACP `RequestError`, native `Error`, key-value object, or other value) into an `AgentError`,
     * inferring the kind (e.g. `spawn` or `protocol`) from the error code.
     *
     * @param err - The caught raw error value.
     * @param context - Optional conversion context: an explicit error `kind` and a message `prefix`.
     * @returns The normalized `AgentError`.
     */
    static fromError(
        err: unknown,
        context: { kind?: AgentErrorKind | undefined; prefix?: string | undefined } = {},
    ): AgentError {
        if (err instanceof AgentError) {
            return err;
        }

        if (err instanceof RequestError) {
            return new AgentError(buildDiagnosticMessage(context.prefix, err.message), {
                kind: context.kind ?? 'protocol',
                code: err.code,
                data: err.data,
                rawError: err,
            });
        }

        if (err instanceof Error) {
            const record = err as unknown as Record<string, unknown>;
            const code = extractErrorCode(record);
            const inferredKind =
                context.kind ??
                (typeof code === 'string' && SPAWN_ERRNO_CODES.has(code) ? 'spawn' : 'unknown');

            return new AgentError(buildDiagnosticMessage(context.prefix, err.message), {
                kind: inferredKind,
                code,
                data: record['data'],
                rawError: err,
            });
        }

        if (isRecord(err)) {
            const code = extractErrorCode(err);
            const rawMessage = err['message'];
            const message =
                typeof rawMessage === 'string' && rawMessage.length > 0
                    ? rawMessage
                    : 'Unknown ACP agent error';
            return new AgentError(buildDiagnosticMessage(context.prefix, message), {
                kind: context.kind ?? (typeof code === 'number' ? 'protocol' : 'unknown'),
                code,
                data: err['data'],
                rawError: err,
            });
        }

        return new AgentError(buildDiagnosticMessage(context.prefix, String(err)), {
            kind: context.kind ?? 'unknown',
            rawError: err,
        });
    }
}
