import { AgentError } from '../../agent';
import { StorageError } from '@bugrca/shared';
import { ParseError } from '@bugrca/shared';
import { GitError } from '../../git';
import { WorkspaceError } from '../../workspace';
import { ZenTaoError } from '../../zentao';

export type SessionErrorKind =
    | 'validation'
    | 'state'
    | 'aborted'
    | 'not_found'
    | 'product_mismatch'
    | 'storage'
    | 'git'
    | 'workspace'
    | 'zentao'
    | 'agent'
    | 'unknown';

/**
 * Optional metadata attached when constructing a `SessionError`.
 */
export interface SessionErrorOptions {
    kind?: SessionErrorKind | undefined;
    bugId?: number | undefined;
    bugProductId?: number | undefined;
    allowedProductIds?: readonly number[] | undefined;
    bugTitle?: string | undefined;
    rawError?: unknown;
}

/**
 * Standardized error raised by session store and orchestration operations.
 */
export class SessionError extends Error {
    public readonly kind: SessionErrorKind;
    public readonly bugId: number | undefined;
    public readonly bugProductId: number | undefined;
    public readonly allowedProductIds: readonly number[] | undefined;
    public readonly bugTitle: string | undefined;
    public readonly rawError: unknown;

    /**
     * Creates a `SessionError` with structured failure classification and optional bug context.
     * Defaults `kind` to `'unknown'` and forwards `options.rawError` as the native `Error` `cause` when provided.
     *
     * @param message - Human-readable description of the session error.
     * @param options - Optional error kind, bug metadata, product mismatch details, and raw underlying error.
     */
    constructor(message: string, options: SessionErrorOptions = {}) {
        super(message, options.rawError !== undefined ? { cause: options.rawError } : undefined);
        this.name = 'SessionError';
        this.kind = options.kind ?? 'unknown';
        this.bugId = options.bugId;
        this.bugProductId = options.bugProductId;
        this.allowedProductIds = options.allowedProductIds;
        this.bugTitle = options.bugTitle;
        this.rawError = options.rawError;
    }

    /**
     * Creates a `SessionError` with `kind: 'validation'` for invalid inputs or configuration.
     *
     * @param message - Description of the validation failure.
     * @param bugId - Optional bug identifier associated with the error.
     * @returns A `SessionError` categorized as `'validation'`.
     */
    static validation(message: string, bugId?: number): SessionError {
        return new SessionError(message, { kind: 'validation', bugId });
    }

    /**
     * Creates a `SessionError` with `kind: 'state'` for invalid session lifecycle transitions or states.
     *
     * @param message - Description of the state conflict or invariant violation.
     * @param bugId - Optional bug identifier associated with the error.
     * @returns A `SessionError` categorized as `'state'`.
     */
    static state(message: string, bugId?: number): SessionError {
        return new SessionError(message, { kind: 'state', bugId });
    }

    /**
     * Creates a `SessionError` with `kind: 'aborted'` when a session operation is cancelled.
     *
     * @param message - Description of the abort reason.
     * @param bugId - Optional bug identifier associated with the error.
     * @param rawError - Optional underlying abort or cancellation error.
     * @returns A `SessionError` categorized as `'aborted'`.
     */
    static aborted(message: string, bugId?: number, rawError?: unknown): SessionError {
        return new SessionError(message, { kind: 'aborted', bugId, rawError });
    }

    /**
     * Creates a `SessionError` with `kind: 'not_found'` when a requested session or resource does not exist.
     *
     * @param message - Description of the missing resource.
     * @param bugId - Optional bug identifier associated with the error.
     * @returns A `SessionError` categorized as `'not_found'`.
     */
    static notFound(message: string, bugId?: number): SessionError {
        return new SessionError(message, { kind: 'not_found', bugId });
    }

    /**
     * Creates a `SessionError` with `kind: 'product_mismatch'` when a bug belongs to a product outside the configured allowlist.
     *
     * @param params - Product mismatch details including `bugId`, `allowedProductIds`, and optional `bugProductId` and `bugTitle`.
     * @returns A `SessionError` categorized as `'product_mismatch'` with formatted product details.
     */
    static productMismatch(params: {
        bugId: number;
        bugProductId?: number | undefined;
        allowedProductIds: readonly number[];
        bugTitle?: string | undefined;
    }): SessionError {
        const actualLabel =
            params.bugProductId !== undefined ? `product #${params.bugProductId}` : 'unknown product';
        const allowedLabel = params.allowedProductIds.map((id) => `#${id}`).join(', ');
        return new SessionError(
            `Bug #${params.bugId} belongs to ${actualLabel}, which is outside configured productIds [${allowedLabel}]`,
            {
                kind: 'product_mismatch',
                bugId: params.bugId,
                bugProductId: params.bugProductId,
                allowedProductIds: params.allowedProductIds,
                bugTitle: params.bugTitle,
            },
        );
    }

    /**
     * Wraps an unknown thrown value into a `SessionError`, classifying known subsystem errors by type.
     * Returns existing `SessionError` instances unchanged and maps `ParseError`, `StorageError`, `GitError`, `WorkspaceError`, `ZenTaoError`, and `AgentError` to their corresponding `SessionErrorKind`.
     *
     * @param err - Unknown error value caught during a session operation.
     * @param context - Optional `bugId` and message `prefix` to attach to the wrapped error.
     * @returns A `SessionError` instance representing `err`.
     */
    static fromError(
        err: unknown,
        context: { bugId?: number | undefined; prefix?: string | undefined } = {},
    ): SessionError {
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
