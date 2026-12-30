import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { ZenTaoError } from '../errors/ZenTaoError';

export const MAX_ERROR_DIAGNOSTIC_BYTES = 64 * 1024;

export function parseSiteBaseUrl(rawBaseUrl: string): { normalized: string; siteBaseUrl: URL } {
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

export function resolveSameOriginUrl(input: string, siteBaseUrl: URL): URL {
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

export async function inspectAndPrepareStream(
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
        MAX_ERROR_DIAGNOSTIC_BYTES,
    );

    if (isHtmlMime && destExt !== '.html' && destExt !== '.htm') {
        await remainingReader?.cancel().catch(() => undefined);
        throw new ZenTaoError(
            `Unexpected ${mime} response while downloading file`,
            response.status,
            buffer.subarray(0, MAX_ERROR_DIAGNOSTIC_BYTES).toString('utf8'),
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
                isValidJson
                    ? parsed
                    : buffer.subarray(0, MAX_ERROR_DIAGNOSTIC_BYTES).toString('utf8'),
            );
        }
    }

    return () => toNodeReadable(body, buffer, remainingReader);
}
