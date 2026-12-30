import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { logger, parsePositiveInteger } from '@bugrca/shared';
import {
    downloadDingTalkFile,
    type DownloadDingTalkFileOptions,
    type DownloadDingTalkFileResult,
} from '../dingtalk-drive';
import { ZenTaoError } from '../errors/ZenTaoError';
import { AuthApi } from '../modules/AuthApi';
import { BugApi } from '../modules/BugApi';
import { ProductApi } from '../modules/ProductApi';
import {
    type BugId,
    type DownloadFileOptions,
    type DownloadFileResult,
    type ProductId,
    type ZenTaoBugDetailData,
    type ZenTaoBugListItem,
    type ZenTaoConfig,
    type ZenTaoProduct,
    toProductId,
} from '../types';
import { HttpClient } from './HttpClient';
import { inspectAndPrepareStream, parseSiteBaseUrl, resolveSameOriginUrl } from './downloadStream';
import {
    isAuthExpiredError,
    mapWithConcurrency,
    raceWithAbort,
    runWithTransientRetry,
} from './retryHelpers';

const log = logger.tag('ZenTaoClient');

const DEFAULT_PRODUCT_CONCURRENCY = 2;
const DEFAULT_PRODUCT_MAX_RETRIES = 2;
const DEFAULT_PRODUCT_RETRY_DELAY_MS = 250;

export interface GetAllBugsOptions {
    productIds?: readonly (ProductId | number)[] | undefined;
    signal?: AbortSignal | undefined;
    concurrency?: number | undefined;
    maxRetries?: number | undefined;
    retryDelayMs?: number | undefined;
}

function validatePositiveConcurrency(value: number, fieldName: string): number {
    try {
        return parsePositiveInteger(value, fieldName);
    } catch {
        throw new ZenTaoError(`${fieldName} must be a positive integer`);
    }
}

function normalizeProductIds(
    rawIds: readonly (ProductId | number)[],
    fieldName: string,
): ProductId[] {
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
        throw new ZenTaoError(`${fieldName} must be a non-empty array of positive integers`);
    }
    const seen = new Set<number>();
    const result: ProductId[] = [];
    for (let i = 0; i < rawIds.length; i += 1) {
        let id: ProductId;
        try {
            id = toProductId(rawIds[i]!, `${fieldName}[${i}]`);
        } catch {
            throw new ZenTaoError(`${fieldName}[${i}] must be a positive integer`);
        }
        if (!seen.has(id)) {
            seen.add(id);
            result.push(id);
        }
    }
    return result;
}

export class ZenTaoClient {
    private token: string | undefined = undefined;
    private tokenVersion = 0;
    private credentials: { account: string; password: string } | undefined = undefined;
    private reloginPromise: Promise<void> | undefined = undefined;

    private readonly siteBaseUrl: URL;
    private readonly productIds: readonly ProductId[] | undefined;
    private readonly productConcurrency: number;
    private readonly httpClient: HttpClient;
    private readonly authApi: AuthApi;
    private readonly productApi: ProductApi;
    private readonly bugApi: BugApi;

    constructor(config: ZenTaoConfig) {
        const { normalized, siteBaseUrl } = parseSiteBaseUrl(config.baseUrl);
        this.siteBaseUrl = siteBaseUrl;
        this.productIds =
            config.productIds !== undefined
                ? normalizeProductIds(config.productIds, 'productIds')
                : undefined;
        this.productConcurrency =
            config.productConcurrency !== undefined
                ? validatePositiveConcurrency(config.productConcurrency, 'productConcurrency')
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
        const targetProductIds =
            options?.productIds !== undefined
                ? normalizeProductIds(options.productIds, 'productIds')
                : this.productIds;
        if (!targetProductIds || targetProductIds.length === 0) {
            throw new ZenTaoError(
                'productIds must be configured as a non-empty array of positive integers',
            );
        }

        const concurrency =
            options?.concurrency !== undefined
                ? validatePositiveConcurrency(options.concurrency, 'concurrency')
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

        const bugLists = await mapWithConcurrency(
            targetProductIds,
            concurrency,
            signal,
            (productId) =>
                runWithTransientRetry(
                    () =>
                        this.getBugsByProductId(
                            productId,
                            signal !== undefined ? { signal } : undefined,
                        ),
                    maxRetries,
                    retryDelayMs,
                    signal,
                    `product ${productId} bugs`,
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

    /**
     * Downloads a file from a DingTalk Drive share link using Playwright.
     * Supports extraction password entry, QR code authentication capture via `onQrCode`/`qrCodeSavePath`, and optional login state persistence.
     *
     * @param options - DingTalk Drive share URL, destination path/directory, optional password, and QR/browser options.
     * @returns Downloaded file metadata including path, suggested filename, byte size, and QR trigger state.
     */
    async downloadDingTalkFile(
        options: DownloadDingTalkFileOptions,
    ): Promise<DownloadDingTalkFileResult> {
        return downloadDingTalkFile(options);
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
