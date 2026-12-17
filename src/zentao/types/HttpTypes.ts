export interface HttpClientConfig {
    baseUrl: string;
    timeout?: number | undefined;
    getToken?: (() => string | undefined) | undefined;
}

export interface RequestOptions {
    params?: Record<string, string | number | boolean | undefined | null>;
    data?: unknown;
    headers?: Record<string, string>;
    timeout?: number;
    auth?: boolean;
    signal?: AbortSignal | undefined;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

export interface RawRequestOptions {
    headers?: Record<string, string> | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    auth?: boolean | undefined;
}

export interface RawStreamResponse {
    response: Response;
    signal: AbortSignal;
    release: () => void;
    mapError: (error: unknown) => Error;
}

export interface DownloadFileOptions {
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
}

export interface DownloadFileResult {
    path: string;
    bytesWritten: number;
    contentType?: string;
}
