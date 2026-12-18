import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { isRecord, logger, ParseError } from '../../utils';
import { ZenTaoError } from '../errors/ZenTaoError';
import { HttpClient } from './HttpClient';
import { AuthApi } from '../modules/AuthApi';
import { ProductApi } from '../modules/ProductApi';
import { BugApi } from '../modules/BugApi';
import type {
    BugId,
    DownloadFileOptions,
    DownloadFileResult,
    ProductId,
    ZenTaoConfig,
    ZenTaoProduct,
    ZenTaoBugListItem,
    ZenTaoBugDetailData,
} from '../types';

const log = logger.tag('ZenTaoClient');

const MaxErrorDiagnosticBytes = 64 * 1024;

function parseSiteBaseUrl(rawBaseUrl: string): { normalized: string; siteBaseUrl: URL } {
    const normalized = rawBaseUrl.trim().replace(/\/+$/, '');
    if (!normalized) {
        throw new ZenTaoError('baseUrl is required');
    }

    let parsed: URL;
    try {
        parsed = new URL(`${normalized}/`);
    } catch (error) {
        throw new ZenTaoError(
            `Invalid ZenTao baseUrl: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ZenTaoError(`Unsupported ZenTao baseUrl protocol: ${parsed.protocol}`);
    }

    return { normalized, siteBaseUrl: parsed };
}

function resolveSameOriginUrl(input: string, siteBaseUrl: URL): URL {
    const trimmed = input.trim();
    if (!trimmed) {
        throw new ZenTaoError('Download URL must be a non-empty string');
    }

    let resolved: URL;
    try {
        resolved = new URL(trimmed, siteBaseUrl);
    } catch (error) {
        throw new ZenTaoError(
            `Invalid download URL: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
        throw new ZenTaoError(`Unsupported download URL protocol: ${resolved.protocol}`);
    }

    if (resolved.origin !== siteBaseUrl.origin) {
        throw new ZenTaoError(
            `Refusing cross-origin download URL: expected ${siteBaseUrl.origin}, got ${resolved.origin}`,
        );
    }

    return resolved;
}

function isErrorJsonEnvelope(parsed: unknown): boolean {
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return false;
    }
    const record = parsed as Record<string, unknown>;
    return record['status'] === 'fail' || 'error' in record;
}

async function readBoundedPrefix(
    body: NonNullable<Response['body']>,
    maxBytes: number,
): Promise<{
    buffer: Buffer;
    truncated: boolean;
    remainingReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
}> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (total <= maxBytes) {
        const { done, value } = await reader.read();
        if (done) {
            return { buffer: Buffer.concat(chunks), truncated: false, remainingReader: undefined };
        }
        chunks.push(value);
        total += value.byteLength;
    }

    return { buffer: Buffer.concat(chunks), truncated: true, remainingReader: reader };
}

function toNodeReadable(
    body: NonNullable<Response['body']>,
    prefix?: Buffer,
    remainingReader?: ReadableStreamDefaultReader<Uint8Array>,
): Readable {
    if (!prefix) {
        return Readable.fromWeb(body as unknown as NodeReadableStream);
    }
    if (!remainingReader) {
        return Readable.from([prefix]);
    }

    return Readable.from(
        (async function* () {
            yield prefix;
            try {
                while (true) {
                    const { done, value } = await remainingReader.read();
                    if (done) {
                        break;
                    }
                    yield value;
                }
            } finally {
                remainingReader.releaseLock();
            }
        })(),
    );
}

async function inspectAndPrepareStream(
    response: Response,
    destPath: string,
): Promise<() => Readable> {
    const body = response.body;
    if (!body) {
        throw new ZenTaoError('Response body is empty', response.status);
    }

    const contentDisposition = response.headers.get('Content-Disposition') ?? '';
    const hasAttachmentDisposition = /\battachment\b/i.test(contentDisposition);
    const contentType = response.headers.get('Content-Type') ?? '';
    const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    const isJsonMime = mime === 'application/json' || mime.endsWith('+json');
    const isHtmlMime = mime === 'text/html' || mime === 'application/xhtml+xml';

    if (hasAttachmentDisposition || (!isJsonMime && !isHtmlMime)) {
        return () => toNodeReadable(body);
    }

    const destExt = path.extname(destPath).toLowerCase();
    const { buffer, truncated, remainingReader } = await readBoundedPrefix(
        body,
        MaxErrorDiagnosticBytes,
    );

    if (isHtmlMime && destExt !== '.html' && destExt !== '.htm') {
        await remainingReader?.cancel().catch(() => undefined);
        throw new ZenTaoError(
            `Unexpected ${mime} response while downloading file`,
            response.status,
            buffer.subarray(0, MaxErrorDiagnosticBytes).toString('utf8'),
        );
    }

    if (isJsonMime) {
        const text = buffer.toString('utf8');
        let parsed: unknown;
        let isValidJson = false;
        if (!truncated) {
            try {
                parsed = JSON.parse(text);
                isValidJson = true;
            } catch {
                isValidJson = false;
            }
        }

        if (destExt !== '.json' || (isValidJson && isErrorJsonEnvelope(parsed))) {
            await remainingReader?.cancel().catch(() => undefined);
            throw new ZenTaoError(
                `Unexpected ${mime} response while downloading file`,
                response.status,
                isValidJson ? parsed : buffer.subarray(0, MaxErrorDiagnosticBytes).toString('utf8'),
            );
        }
    }

    return () => toNodeReadable(body, buffer, remainingReader);
}

const DEFAULT_PRODUCT_CONCURRENCY = 2;
const DEFAULT_PRODUCT_MAX_RETRIES = 2;
const DEFAULT_PRODUCT_RETRY_DELAY_MS = 250;

export interface GetAllBugsOptions {
    signal?: AbortSignal | undefined;
    concurrency?: number | undefined;
    maxRetries?: number | undefined;
    retryDelayMs?: number | undefined;
}

function validatePositiveInt(value: number, fieldName: string): number {
    if (!Number.isInteger(value) || value <= 0) {
        throw new ZenTaoError(`${fieldName} must be a positive integer`);
    }
    return value;
}

const AUTH_EXPIRED_MESSAGE_REGEX =
    /unauthoriz|not logged in|login required|session expired|token.*(?:invalid|expired)|please login|请.*登录|未登录|登录.*过期|登录.*失效|会话.*过期|授权.*失败/i;

const HTML_OR_LOGIN_REDIRECT_REGEX =
    /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<form\b|<script\b|<!--)/i;

const LOGIN_MARKER_REGEX =
    /(?:\/user[-_/]login\b|\/users\/login\b|m=user&f=login|name=["']account["']|zentaosid)/i;

function looksLikeLoginOrHtmlPayload(text: string): boolean {
    const sample = text.slice(0, MaxErrorDiagnosticBytes);
    return HTML_OR_LOGIN_REDIRECT_REGEX.test(sample) || LOGIN_MARKER_REGEX.test(sample);
}

function isAuthExpiredError(error: unknown): boolean {
    if (error instanceof ParseError) {
        return (
            error.path === 'response' &&
            typeof error.received === 'string' &&
            looksLikeLoginOrHtmlPayload(error.received)
        );
    }

    if (!(error instanceof ZenTaoError)) {
        return false;
    }

    if (error.code === 401 || error.code === 403) {
        return true;
    }

    if (typeof error.response === 'string') {
        return (
            error.message.includes('text/html') ||
            error.message.includes('application/xhtml+xml') ||
            looksLikeLoginOrHtmlPayload(error.response)
        );
    }

    if (isRecord(error.response)) {
        const respCode = error.response['code'] ?? error.response['status'];
        if (respCode === 401 || respCode === 403) {
            return true;
        }
        const candidates = [
            error.response['message'],
            error.response['error'],
            error.response['reason'],
            error.message,
        ];
        for (const candidate of candidates) {
            if (typeof candidate === 'string' && AUTH_EXPIRED_MESSAGE_REGEX.test(candidate)) {
                return true;
            }
        }
    }

    return AUTH_EXPIRED_MESSAGE_REGEX.test(error.message);
}

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        throw new ZenTaoError('Request aborted');
    }
    return await new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
            reject(new ZenTaoError('Request aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (val) => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

function isRetryableZenTaoError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) {
        return false;
    }
    if (!(error instanceof ZenTaoError)) {
        return false;
    }
    if (error.message === 'Request aborted') {
        return false;
    }
    if (isAuthExpiredError(error)) {
        return false;
    }
    if (error.code === undefined) {
        return true;
    }
    return error.code === 429 || error.code >= 500;
}

async function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        throw new ZenTaoError('Request aborted');
    }
    if (ms <= 0) {
        return;
    }
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new ZenTaoError('Request aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function runWithTransientRetry<T>(
    operation: () => Promise<T>,
    maxRetries: number,
    baseDelayMs: number,
    signal?: AbortSignal,
    label?: string,
): Promise<T> {
    let attempt = 0;
    while (true) {
        if (signal?.aborted) {
            throw new ZenTaoError('Request aborted');
        }
        try {
            return await operation();
        } catch (error) {
            if (attempt >= maxRetries || !isRetryableZenTaoError(error, signal)) {
                throw error;
            }
            attempt += 1;
            const waitMs = baseDelayMs * attempt;
            log.warn(
                `Retrying ${label ?? 'ZenTao request'} (attempt ${attempt}/${maxRetries}) after transient error: ${error instanceof Error ? error.message : String(error)}`,
            );
            await delayWithSignal(waitMs, signal);
        }
    }
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    signal: AbortSignal | undefined,
    worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    if (items.length === 0) {
        return [];
    }
    const results = new Array<R>(items.length);
    const workerCount = Math.min(concurrency, items.length);
    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
        while (true) {
            if (signal?.aborted) {
                throw new ZenTaoError('Request aborted');
            }
            const currentIndex = nextIndex;
            nextIndex += 1;
            if (currentIndex >= items.length) {
                return;
            }
            results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
        }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return results;
}

export class ZenTaoClient {
    private token: string | undefined = undefined;
    private tokenVersion = 0;
    private credentials: { account: string; password: string } | undefined = undefined;
    private reloginPromise: Promise<void> | undefined = undefined;

    private readonly siteBaseUrl: URL;
    private readonly productConcurrency: number;
    private readonly httpClient: HttpClient;
    private readonly authApi: AuthApi;
    private readonly productApi: ProductApi;
    private readonly bugApi: BugApi;

    constructor(config: ZenTaoConfig) {
        const { normalized, siteBaseUrl } = parseSiteBaseUrl(config.baseUrl);
        this.siteBaseUrl = siteBaseUrl;
        this.productConcurrency =
            config.productConcurrency !== undefined
                ? validatePositiveInt(config.productConcurrency, 'productConcurrency')
                : DEFAULT_PRODUCT_CONCURRENCY;

        this.httpClient = new HttpClient({
            baseUrl: `${normalized}/api.php/v2`,
            timeout: undefined,
            getToken: () => this.token,
        });

        this.authApi = new AuthApi(this.httpClient);
        this.productApi = new ProductApi(this.httpClient);
        this.bugApi = new BugApi(this.httpClient);

        log.info('ZenTaoClient initialized');
    }

    async login(account: string, password: string): Promise<void> {
        this.credentials = { account, password };
        const response = await this.authApi.login(account, password);
        this.token = response;
        this.tokenVersion += 1;
    }

    async getProducts(options?: { signal?: AbortSignal | undefined }): Promise<ZenTaoProduct[]> {
        return this.runWithAuthRetry(() => this.productApi.getProducts(options), options?.signal);
    }

    async getBugsByProductId(
        productId: ProductId,
        options?: { signal?: AbortSignal | undefined },
    ): Promise<ZenTaoBugListItem[]> {
        return this.runWithAuthRetry(
            () => this.bugApi.getBugsByProductId(productId, options),
            options?.signal,
        );
    }

    async getAllBugs(options?: GetAllBugsOptions): Promise<ZenTaoBugListItem[]> {
        const concurrency =
            options?.concurrency !== undefined
                ? validatePositiveInt(options.concurrency, 'concurrency')
                : this.productConcurrency;
        const maxRetries =
            options?.maxRetries !== undefined && options.maxRetries >= 0
                ? Math.floor(options.maxRetries)
                : DEFAULT_PRODUCT_MAX_RETRIES;
        const retryDelayMs =
            options?.retryDelayMs !== undefined && options.retryDelayMs >= 0
                ? options.retryDelayMs
                : DEFAULT_PRODUCT_RETRY_DELAY_MS;
        const signal = options?.signal;

        const products = await runWithTransientRetry(
            () => this.getProducts(signal !== undefined ? { signal } : undefined),
            maxRetries,
            retryDelayMs,
            signal,
            'getProducts',
        );

        const bugLists = await mapWithConcurrency(
            products,
            concurrency,
            signal,
            (product) =>
                runWithTransientRetry(
                    () =>
                        this.getBugsByProductId(
                            product.id,
                            signal !== undefined ? { signal } : undefined,
                        ),
                    maxRetries,
                    retryDelayMs,
                    signal,
                    `product ${product.id} bugs`,
                ),
        );
        return bugLists.flat();
    }

    async getBugDetail(
        bugId: BugId,
        options?: { signal?: AbortSignal | undefined },
    ): Promise<ZenTaoBugDetailData> {
        return this.runWithAuthRetry(
            () => this.bugApi.getBugDetail(bugId, options),
            options?.signal,
        );
    }

    async downloadFile(
        url: string,
        destPath: string,
        options?: DownloadFileOptions,
    ): Promise<DownloadFileResult> {
        return this.runWithAuthRetry(
            () => this.downloadFileOnce(url, destPath, options),
            options?.signal,
        );
    }

    private async downloadFileOnce(
        url: string,
        destPath: string,
        options?: DownloadFileOptions,
    ): Promise<DownloadFileResult> {
        if (typeof destPath !== 'string' || destPath.trim().length === 0) {
            throw new ZenTaoError('Destination path must be a non-empty string');
        }

        const resolvedUrl = resolveSameOriginUrl(url, this.siteBaseUrl);
        const resolvedDest = path.resolve(destPath);
        const destDir = path.dirname(resolvedDest);
        const tempPath = path.join(destDir, `.${path.basename(resolvedDest)}.${randomUUID()}.tmp`);

        const { response, signal, release, mapError } = await this.httpClient.getStream(
            resolvedUrl,
            {
                timeoutMs: options?.timeoutMs,
                signal: options?.signal,
            },
        );

        let tempCreated = false;
        try {
            const createSourceStream = await inspectAndPrepareStream(response, resolvedDest);
            const rawContentType = response.headers.get('Content-Type')?.trim();

            await mkdir(destDir, { recursive: true });
            tempCreated = true;

            let bytesWritten = 0;
            const byteCounter = new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                    bytesWritten += chunk.byteLength;
                    callback(null, chunk);
                },
            });

            await pipeline(createSourceStream(), byteCounter, createWriteStream(tempPath), {
                signal,
            });
            await rename(tempPath, resolvedDest);
            tempCreated = false;

            log.info(`Downloaded ${bytesWritten} bytes from ${resolvedUrl} to ${resolvedDest}`);

            const result: DownloadFileResult = {
                path: resolvedDest,
                bytesWritten,
            };
            if (rawContentType) {
                result.contentType = rawContentType;
            }
            return result;
        } catch (error) {
            if (tempCreated) {
                await rm(tempPath, { force: true }).catch(() => undefined);
            }
            throw mapError(error);
        } finally {
            release();
        }
    }

    private async ensureFreshSession(
        staleTokenVersion: number,
        signal?: AbortSignal,
    ): Promise<boolean> {
        if (!this.credentials) {
            return false;
        }
        if (this.tokenVersion !== staleTokenVersion) {
            return true;
        }
        if (!this.reloginPromise) {
            const { account, password } = this.credentials;
            const relogin = (async () => {
                try {
                    const nextToken = await this.authApi.login(account, password);
                    this.token = nextToken;
                    this.tokenVersion += 1;
                    log.info('ZenTao session expired; auto-relogin succeeded');
                } finally {
                    this.reloginPromise = undefined;
                }
            })();
            relogin.catch(() => undefined);
            this.reloginPromise = relogin;
        }
        await raceWithAbort(this.reloginPromise, signal);
        return true;
    }

    private async runWithAuthRetry<T>(
        operation: () => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        const tokenVersionBeforeCall = this.tokenVersion;
        try {
            return await operation();
        } catch (error) {
            if (signal?.aborted || !this.credentials || !isAuthExpiredError(error)) {
                throw error;
            }
            const refreshed = await this.ensureFreshSession(tokenVersionBeforeCall, signal);
            if (!refreshed) {
                throw error;
            }
            return await operation();
        }
    }
}
