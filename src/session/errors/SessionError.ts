import { AgentError } from '../../agent';
import { StorageError } from '../../storage';
import { GitError, ParseError, WorkspaceError } from '../../utils';
import { ZenTaoError } from '../../zentao';

export type SessionErrorKind =
    | 'validation'
    | 'state'
    | 'aborted'
    | 'not_found'
    | 'storage'
    | 'git'
    | 'workspace'
    | 'zentao'
    | 'agent'
    | 'unknown';

export interface SessionErrorOptions {
    kind?: SessionErrorKind | undefined;
    bugId?: number | undefined;
    rawError?: unknown;
}

/**
 * Standardized error raised by session store and orchestration operations.
 */
export class SessionError extends Error {
    public readonly kind: SessionErrorKind;
    public readonly bugId: number | undefined;
    public readonly rawError: unknown;

    constructor(message: string, options: SessionErrorOptions = {}) {
        super(message, options.rawError !== undefined ? { cause: options.rawError } : undefined);
        this.name = 'SessionError';
        this.kind = options.kind ?? 'unknown';
        this.bugId = options.bugId;
        this.rawError = options.rawError;
    }

    static validation(message: string, bugId?: number): SessionError {
        return new SessionError(message, { kind: 'validation', bugId });
    }

    static state(message: string, bugId?: number): SessionError {
        return new SessionError(message, { kind: 'state', bugId });
    }

    static aborted(message: string, bugId?: number, rawError?: unknown): SessionError {
        return new SessionError(message, { kind: 'aborted', bugId, rawError });
    }

    static notFound(message: string, bugId?: number): SessionError {
        return new SessionError(message, { kind: 'not_found', bugId });
    }

    static fromError(err: unknown, context: { bugId?: number | undefined; prefix?: string | undefined } = {}): SessionError {
        if (err instanceof SessionError) {
            return err;
        }

        const rawMessage = err instanceof Error ? err.message : String(err);
        const message = context.prefix ? `${context.prefix}: ${rawMessage}` : rawMessage;

        let kind: SessionErrorKind = 'unknown';
        if (err instanceof ParseError) {
            kind = 'validation';
        } else if (err instanceof StorageError) {
            kind = 'storage';
        } else if (err instanceof GitError) {
            kind = err.kind === 'aborted' ? 'aborted' : 'git';
        } else if (err instanceof WorkspaceError) {
            kind = 'workspace';
        } else if (err instanceof ZenTaoError) {
            kind = 'zentao';
        } else if (err instanceof AgentError) {
            kind = 'agent';
        }

        return new SessionError(message, {
            kind,
            bugId: context.bugId,
            rawError: err,
        });
    }
}
