import { isRecord } from '../../utils';

/**
 * Extracts the nested `response.data` object from an error record when present.
 *
 * @param err - Error object record to inspect for an HTTP response payload.
 * @returns The `response.data` record if present and object-like, otherwise `undefined`.
 */
function extractResponseData(err: Record<string, unknown>): Record<string, unknown> | undefined {
    const response = err['response'];
    if (!isRecord(response)) {
        return undefined;
    }
    const data = response['data'];
    return isRecord(data) ? data : undefined;
}

/**
 * Parses a raw numeric or numeric-string error code into a finite number.
 *
 * @param rawCode - Candidate error code value from an SDK or API error.
 * @returns The finite numeric error code, or `undefined` if it cannot be parsed.
 */
function parseErrorCode(rawCode: unknown): number | undefined {
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
        return rawCode;
    }
    if (typeof rawCode === 'string' && rawCode.trim() !== '') {
        const parsed = Number(rawCode);
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}

/**
 * Represents an error raised by Feishu notification operations, optionally carrying an API error code and raw cause.
 */
export class NotificationError extends Error {
    /**
     * Creates a `NotificationError` with a message and optional Feishu error metadata.
     *
     * @param message - Human-readable error description.
     * @param code - Optional numeric Feishu API error code.
     * @param rawError - Optional underlying error or response object for diagnostics.
     */
    constructor(
        message: string,
        public readonly code?: number,
        public readonly rawError?: unknown,
    ) {
        super(message);
        this.name = 'NotificationError';
    }

    /**
     * Normalizes an unknown Lark SDK or HTTP error into a `NotificationError` instance.
     * Returns `err` unchanged if it is already a `NotificationError`; otherwise extracts `code` and message fields from `response.data` or the top-level error object.
     *
     * @param err - Unknown error thrown by a Feishu SDK call or transport layer.
     * @returns A `NotificationError` wrapping the extracted message, optional numeric code, and raw error.
     */
    static fromLarkError(err: unknown): NotificationError {
        if (err instanceof NotificationError) {
            return err;
        }
        if (!isRecord(err)) {
            return new NotificationError(String(err));
        }

        const resData = extractResponseData(err);
        const rawCode = resData?.['code'] ?? err['code'];
        const parsedCode = parseErrorCode(rawCode);
        const rawMsg = resData?.['msg'] ?? err['msg'] ?? err['message'] ?? 'Unknown Feishu error';

        return new NotificationError(String(rawMsg), parsedCode, err);
    }
}
