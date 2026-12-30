import { isRecord, logger, ParseError } from '@bugrca/shared';
import { ZenTaoError } from '../errors/ZenTaoError';
import { MAX_ERROR_DIAGNOSTIC_BYTES } from './downloadStream';

const log = logger.tag('ZenTaoClient');

const AUTH_EXPIRED_MESSAGE_REGEX =
    /unauthoriz|not logged in|login required|session expired|token.*(?:invalid|expired)|please login|请.*登录|未登录|登录.*过期|登录.*失效|会话.*过期|授权.*失败/i;

const HTML_OR_LOGIN_REDIRECT_REGEX =
    /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<form\b|<script\b|<!--)/i;

const LOGIN_MARKER_REGEX =
    /(?:\/user[-_/]login\b|\/users\/login\b|m=user&f=login|name=["']account["']|zentaosid)/i;

function looksLikeLoginOrHtmlPayload(text: string): boolean {
    const sample = text.slice(0, MAX_ERROR_DIAGNOSTIC_BYTES);
    return HTML_OR_LOGIN_REDIRECT_REGEX.test(sample) || LOGIN_MARKER_REGEX.test(sample);
}

export function isAuthExpiredError(error: unknown): boolean {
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

export async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

export async function runWithTransientRetry<T>(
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

export async function mapWithConcurrency<T, R>(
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
