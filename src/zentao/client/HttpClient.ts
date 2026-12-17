import {
    type RequestOptions,
    type RawRequestOptions,
    type RawStreamResponse,
    type HttpMethod,
    type HttpClientConfig,
} from '../types/HttpTypes';
import { logger } from '../../utils/logger';
import { ZenTaoError } from '../errors/ZenTaoError';

const log = logger.tag('HttpClient');

const DefaultTimeout = 15_000;
const DefaultDownloadTimeout = 300_000;

export class HttpClient {
    private readonly baseUrl: string;
    private readonly timeout: number;
    private readonly getToken: (() => string | undefined) | undefined;

    constructor(config: HttpClientConfig) {
        this.baseUrl = config.baseUrl.replace(/\/+$/, '');
        this.timeout = config.timeout ?? DefaultTimeout;
        this.getToken = config.getToken;

        if (!this.baseUrl) {
            throw new ZenTaoError('baseUrl is required');
        }
        if (this.timeout <= 0) {
            throw new ZenTaoError('timeout must be greater than 0');
        }

        log.info('HttpClient initialized');
    }

    async get(path: string, options?: RequestOptions): Promise<unknown> {
        return this.request('GET', path, options);
    }

    async post(path: string, data?: unknown, options?: RequestOptions): Promise<unknown> {
        return this.request('POST', path, { ...options, data });
    }

    async getStream(target: string | URL, options?: RawRequestOptions): Promise<RawStreamResponse> {
        const url =
            target instanceof URL
                ? target
                : new URL(`${this.baseUrl}/${target.replace(/^\/+/, '')}`);

        const timeoutMs = options?.timeoutMs ?? DefaultDownloadTimeout;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new ZenTaoError('timeoutMs must be greater than 0');
        }

        const headers = new Headers(options?.headers ?? {});
        if (!headers.has('Accept')) {
            headers.set('Accept', '*/*');
        }
        this.applyAuthHeader(headers, options?.auth);

        const timeoutController = new AbortController();
        const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
        const release = (): void => {
            clearTimeout(timer);
        };

        const signal = options?.signal
            ? AbortSignal.any([timeoutController.signal, options.signal])
            : timeoutController.signal;

        try {
            const response = await fetch(url, {
                method: 'GET',
                headers,
                signal,
            });

            if (!response.ok) {
                const errorPayload = await this.readPayload(response);
                throw new ZenTaoError(
                    `Request failed with status ${response.status}`,
                    response.status,
                    errorPayload,
                );
            }

            if (!response.body) {
                throw new ZenTaoError('Response body is empty', response.status);
            }

            log.info(`Stream request to ${url} opened`);
            return {
                response,
                signal,
                release,
                mapError: (error: unknown) =>
                    this.normalizeFetchError(
                        error,
                        timeoutController.signal,
                        options?.signal,
                        timeoutMs,
                    ),
            };
        } catch (error) {
            release();
            throw this.normalizeFetchError(
                error,
                timeoutController.signal,
                options?.signal,
                timeoutMs,
            );
        }
    }

    private async request(
        method: HttpMethod,
        path: string,
        options?: RequestOptions,
    ): Promise<unknown> {
        const url = new URL(`${this.baseUrl}/${path.replace(/^\/+/, '')}`);

        if (options?.params) {
            Object.entries(options.params).forEach(([key, value]) => {
                if (value !== undefined && value !== null) {
                    url.searchParams.append(key, String(value));
                }
            });
        }

        const headers = new Headers(options?.headers ?? {});
        headers.set('Accept', 'application/json');
        this.applyAuthHeader(headers, options?.auth);

        let body: BodyInit | undefined;
        if (options?.data !== undefined) {
            headers.set('Content-Type', 'application/json');
            body = JSON.stringify(options.data);
            log.info(`Request body: ${body}`);
        }

        if (options?.signal?.aborted) {
            throw new ZenTaoError('Request aborted');
        }

        const timeoutMs = options?.timeout ?? this.timeout;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        const signal = options?.signal
            ? AbortSignal.any([controller.signal, options.signal])
            : controller.signal;

        try {
            const response = await fetch(url, {
                method,
                headers,
                signal,
                ...(body !== undefined && body !== null ? { body } : {}),
            });

            const result = await this.readPayload(response);

            if (!response.ok) {
                throw new ZenTaoError(
                    `Request failed with status ${response.status}`,
                    response.status,
                    result,
                );
            }

            log.info(`Request to ${url} completed`);
            return result;
        } catch (error) {
            const normalized = this.normalizeFetchError(
                error,
                controller.signal,
                options?.signal,
                timeoutMs,
            );
            log.warn(`Request to ${url} failed: ${normalized.message}`);
            throw normalized;
        } finally {
            clearTimeout(timeout);
        }
    }

    private applyAuthHeader(headers: Headers, auth?: boolean): void {
        if (auth === false) {
            return;
        }
        const token = this.getToken?.();
        if (token) {
            headers.set('Token', token);
            headers.set('cookie', `zentaosid=${token}`);
        }
    }

    private async readPayload(response: Response): Promise<unknown> {
        if (response.status === 204) return undefined;

        const contentType = response.headers.get('Content-Type') ?? '';
        if (contentType.includes('application/json')) return response.json();

        return response.text();
    }

    private normalizeFetchError(
        error: unknown,
        timeoutSignal: AbortSignal,
        externalSignal: AbortSignal | undefined,
        timeoutMs: number,
    ): ZenTaoError {
        if (error instanceof ZenTaoError) {
            return error;
        }
        if (timeoutSignal.aborted) {
            return new ZenTaoError(`Request timeout after ${timeoutMs}ms`);
        }
        if (externalSignal?.aborted) {
            return new ZenTaoError('Request aborted');
        }
        if (error instanceof Error) {
            const cause = (error as { cause?: unknown }).cause;
            if (cause !== undefined) {
                const causeCode = (cause as { code?: unknown }).code;
                const causeMsg = cause instanceof Error ? cause.message : String(cause);
                const detail =
                    typeof causeCode === 'string' &&
                    causeCode.length > 0 &&
                    !causeMsg.includes(causeCode)
                        ? `${causeCode}: ${causeMsg}`
                        : causeMsg;
                if (detail && detail !== error.message) {
                    return new ZenTaoError(`${error.message} (${detail})`);
                }
            }
            return new ZenTaoError(error.message);
        }
        return new ZenTaoError(String(error));
    }
}
