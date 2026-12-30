import { isRecord } from '../../utils';

/**
 * Extracts a string or finite numeric error code from an error-like record object.
 * Inspects `code` first and falls back to `errcode`.
 *
 * @param err - Error-like record object to inspect.
 * @returns The extracted string or finite number error code, or `undefined` if none is present.
 */
function extractErrorCode(err: Record<string, unknown>): string | number | undefined {
    const rawCode = err['code'] ?? err['errcode'];
    if (typeof rawCode === 'string') {
        return rawCode;
    }
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
        return rawCode;
    }
    return undefined;
}

/**
 * Standardized error raised by SQLite storage operations and SQL helper validations.
 */
export class StorageError extends Error {
    /**
     * Creates a `StorageError` with an optional error code and underlying raw error reference.
     *
     * @param message - Human-readable description of the storage failure.
     * @param code - Optional SQLite or Node error code associated with the failure.
     * @param rawError - Optional original error object that caused this failure.
     */
    constructor(
        message: string,
        public readonly code?: string | number | undefined,
        public readonly rawError?: unknown,
    ) {
        super(message);
        this.name = 'StorageError';
    }

    /**
     * Wraps an unknown thrown value into a `StorageError`, returning existing `StorageError` instances unchanged.
     *
     * @param err - Unknown error value caught during a storage operation.
     * @returns A `StorageError` instance preserving extracted code, message, and raw error when available.
     */
    static fromError(err: unknown): StorageError {
        if (err instanceof StorageError) {
            return err;
        }
        if (!isRecord(err)) {
            return new StorageError(String(err));
        }
        const code = extractErrorCode(err);
        const message =
            err['message'] !== undefined ? String(err['message']) : 'Storage operation failed';
        return new StorageError(message, code, err);
    }
}
