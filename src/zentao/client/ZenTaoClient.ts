import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { logger } from '../../utils/logger';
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

export class ZenTaoClient {
    private token: string | undefined = undefined;

    private readonly siteBaseUrl: URL;
    private readonly httpClient: HttpClient;
    private readonly authApi: AuthApi;
    private readonly productApi: ProductApi;
    private readonly bugApi: BugApi;

    constructor(config: ZenTaoConfig) {
        const { normalized, siteBaseUrl } = parseSiteBaseUrl(config.baseUrl);
        this.siteBaseUrl = siteBaseUrl;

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
        const response = await this.authApi.login(account, password);
        this.token = response;
    }

    async getProducts(): Promise<ZenTaoProduct[]> {
        return this.productApi.getProducts();
    }

    async getBugsByProductId(productId: ProductId): Promise<ZenTaoBugListItem[]> {
        return this.bugApi.getBugsByProductId(productId);
    }

    async getAllBugs(): Promise<ZenTaoBugListItem[]> {
        const products = await this.getProducts();
        const bugLists = await Promise.all(
            products.map((product) => this.bugApi.getBugsByProductId(product.id)),
        );
        return bugLists.flat();
    }

    async getBugDetail(bugId: BugId): Promise<ZenTaoBugDetailData> {
        return this.bugApi.getBugDetail(bugId);
    }

    async downloadFile(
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
}
