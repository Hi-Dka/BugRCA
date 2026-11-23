import { isRecord } from '../../utils';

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

export class StorageError extends Error {
    constructor(
        message: string,
        public readonly code?: string | number | undefined,
        public readonly rawError?: unknown,
    ) {
        super(message);
        this.name = 'StorageError';
    }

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
