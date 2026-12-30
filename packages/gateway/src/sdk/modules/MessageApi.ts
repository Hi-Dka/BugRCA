import { randomUUID } from 'node:crypto';
import { isRecord, logger } from '@bugrca/shared';
import {
    NotificationError,
    resolveDefaultReceiverTarget,
    type FeishuCardPayload,
    type ReceiverTarget,
    type ReplyOptions,
    type SendCardOptions,
    type SendMessageResult,
} from '@bugrca/shared';
import { type LarkManager } from '../LarkManager';

const log = logger.tag('MessageApi');

/**
 * Represents the subset of fields returned by Feishu IM message create, reply, and patch endpoints.
 */
interface LarkMessageResponse {
    code?: number | undefined;
    msg?: string | undefined;
    data?:
        | {
              message_id?: string | undefined;
              root_id?: string | undefined;
              parent_id?: string | undefined;
              thread_id?: string | undefined;
              chat_id?: string | undefined;
              create_time?: string | undefined;
          }
        | undefined;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 150;

const TRANSIENT_ERROR_CODES = new Set([
    'ECONNRESET',
    'ECONNABORTED',
    'ETIMEDOUT',
    'EPIPE',
    'EAI_AGAIN',
    'ENOTFOUND',
    'UND_ERR_SOCKET',
]);

const TRANSIENT_MESSAGE_PATTERN =
    /socket hang up|econnreset|network error|tls|client network socket disconnected/i;

/**
 * Defines retry settings for transient transport failures in `MessageApi`.
 */
export interface MessageRetryOptions {
    maxRetries?: number | undefined;
    retryDelayMs?: number | undefined;
}

/**
 * Reads a non-empty string error code from an error object or its nested `cause`.
 *
 * @param err - Unknown error value to inspect.
 * @returns The extracted error code string, or `undefined` if none is present.
 */
function readErrorCode(err: unknown): string | undefined {
    if (!isRecord(err)) {
        return undefined;
    }
    const direct = err['code'];
    if (typeof direct === 'string' && direct.length > 0) {
        return direct;
    }
    const cause = err['cause'];
    if (isRecord(cause) && typeof cause['code'] === 'string' && cause['code'].length > 0) {
        return cause['code'];
    }
    return undefined;
}

/**
 * Reads a finite HTTP status code from an error object's nested `response.status` field.
 *
 * @param err - Unknown error value to inspect.
 * @returns The finite numeric HTTP status code, or `undefined` if unavailable.
 */
function readHttpStatus(err: unknown): number | undefined {
    if (!isRecord(err)) {
        return undefined;
    }
    const response = err['response'];
    if (!isRecord(response)) {
        return undefined;
    }
    const status = response['status'];
    return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

/**
 * Determines whether an error represents a transient network or server failure that is safe to retry.
 * Never retries `NotificationError` instances or HTTP 4xx responses; retries known transient socket codes, HTTP 5xx statuses, and matching network error messages.
 *
 * @param err - Unknown error thrown during a Feishu message request.
 * @returns `true` if the error is considered transient and retryable, otherwise `false`.
 */
function isTransientTransportError(err: unknown): boolean {
    if (err instanceof NotificationError) {
        return false;
    }
    const status = readHttpStatus(err);
    if (status !== undefined && status < 500) {
        return false;
    }
    const code = readErrorCode(err);
    if (code !== undefined && TRANSIENT_ERROR_CODES.has(code)) {
        return true;
    }
    if (status !== undefined && status >= 500) {
        return true;
    }
    const message =
        err instanceof Error
            ? err.message
            : isRecord(err)
              ? String(err['message'] ?? '')
              : String(err);
    return TRANSIENT_MESSAGE_PATTERN.test(message);
}

/**
 * Delays execution asynchronously for the specified duration in milliseconds.
 * Resolves immediately without scheduling a timer when `ms` is less than or equal to zero.
 *
 * @param ms - Number of milliseconds to wait.
 */
function sleep(ms: number): Promise<void> {
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * Handles sending, replying to, and patching interactive Feishu card messages with transient-error retries.
 */
export class MessageApi {
    private readonly maxRetries: number;
    private readonly retryDelayMs: number;

    /**
     * Creates a `MessageApi` instance with the given `LarkManager` and optional retry configuration.
     * Defaults `maxRetries` to `DEFAULT_MAX_RETRIES` and `retryDelayMs` to `DEFAULT_RETRY_DELAY_MS`.
     *
     * @param larkManager - Manager supplying the Feishu HTTP client and default receiver configuration.
     * @param retryOptions - Optional retry policy overriding maximum retries and base delay.
     */
    constructor(
        private readonly larkManager: LarkManager,
        retryOptions?: MessageRetryOptions,
    ) {
        this.maxRetries = retryOptions?.maxRetries ?? DEFAULT_MAX_RETRIES;
        this.retryDelayMs = retryOptions?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    }

    /**
     * Resolves an explicit recipient target or falls back to the configured default receiver.
     * Throws `NotificationError` if neither `target` nor any default receiver identifier is configured.
     *
     * @param target - Optional explicit recipient target.
     * @returns The validated `ReceiverTarget` to deliver the message to.
     */
    private resolveTarget(target?: ReceiverTarget): ReceiverTarget {
        if (target) {
            return target;
        }
        const resolved = resolveDefaultReceiverTarget(this.larkManager.getConfig());
        if (resolved) {
            return resolved;
        }
        throw new NotificationError(
            'Recipient target must be provided or defaultUserId / defaultOpenId / defaultChatId configured',
        );
    }

    /**
     * Sends an interactive card message to the resolved recipient target.
     * Serializes object card payloads to JSON and generates an idempotency UUID when `options.uuid` is omitted.
     *
     * @param target - Optional recipient target; falls back to configured default receiver when undefined.
     * @param card - Interactive card payload object or pre-serialized JSON string.
     * @param options - Optional send options such as a custom idempotency UUID.
     * @returns A promise resolving to the normalized `SendMessageResult`.
     */
    async sendCard(
        target: ReceiverTarget | undefined,
        card: FeishuCardPayload | Record<string, unknown> | string,
        options?: SendCardOptions,
    ): Promise<SendMessageResult> {
        const resolved = this.resolveTarget(target);
        const content = typeof card === 'string' ? card : JSON.stringify(card);
        const client = this.larkManager.getClient();
        const requestUuid = options?.uuid ?? randomUUID();
        log.debug(`Sending interactive card to ${resolved.type}:${resolved.id}`);

        return this.executeMessageRequest('send message', requestUuid, () =>
            client.im.message.create({
                params: {
                    receive_id_type: resolved.type,
                },
                data: {
                    receive_id: resolved.id,
                    msg_type: 'interactive',
                    content,
                    uuid: requestUuid,
                },
            }),
        );
    }

    /**
     * Replies to an existing Feishu message with an interactive card.
     * Throws `NotificationError` when `messageId` is empty, serializes object card payloads to JSON, and generates an idempotency UUID when `options.uuid` is omitted.
     *
     * @param messageId - Feishu message ID to reply to.
     * @param card - Interactive card payload object or pre-serialized JSON string.
     * @param options - Optional reply options such as a custom idempotency UUID.
     * @returns A promise resolving to the normalized `SendMessageResult`.
     */
    async replyCard(
        messageId: string,
        card: FeishuCardPayload | Record<string, unknown> | string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult> {
        if (!messageId) {
            throw new NotificationError('messageId must be provided to reply');
        }
        const content = typeof card === 'string' ? card : JSON.stringify(card);
        const client = this.larkManager.getClient();
        const requestUuid = options?.uuid ?? randomUUID();
        log.debug(`Replying interactive card to message_id: ${messageId}`);

        return this.executeMessageRequest('reply message', requestUuid, () =>
            client.im.message.reply({
                path: {
                    message_id: messageId,
                },
                data: {
                    msg_type: 'interactive',
                    content,
                    uuid: requestUuid,
                },
            }),
        );
    }

    /**
     * Updates an existing interactive card message in place via `im.message.patch`.
     * Throws `NotificationError` when `messageId` is empty and serializes object card payloads to JSON.
     *
     * @param messageId - Feishu message ID of the card to update.
     * @param card - Updated interactive card payload object or pre-serialized JSON string.
     */
    async patchCard(
        messageId: string,
        card: FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<void> {
        if (!messageId) {
            throw new NotificationError('messageId must be provided to patchCard');
        }
        const content = typeof card === 'string' ? card : JSON.stringify(card);
        const client = this.larkManager.getClient();
        log.debug(`Patching interactive card for message_id: ${messageId}`);

        await this.executeMessageRequest('patch card', randomUUID(), () =>
            client.im.message.patch({
                path: {
                    message_id: messageId,
                },
                data: {
                    content,
                },
            }),
        );
    }

    /**
     * Executes a Feishu message API request with linear-backoff retries on transient transport errors.
     * Validates the API response code, normalizes returned message metadata, and wraps terminal errors via `NotificationError.fromLarkError`.
     *
     * @param action - Human-readable operation label used in log and error messages.
     * @param requestUuid - Idempotency UUID associated with the request for retry logging.
     * @param send - Async callback performing the underlying Feishu SDK request.
     * @returns A promise resolving to the normalized `SendMessageResult`.
     */
    private async executeMessageRequest(
        action: string,
        requestUuid: string,
        send: () => Promise<LarkMessageResponse>,
    ): Promise<SendMessageResult> {
        const maxAttempts = this.maxRetries + 1;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const res = await send();

                if (res.code !== 0 && res.code !== undefined) {
                    throw new NotificationError(
                        res.msg || `Failed to ${action} (code ${res.code})`,
                        res.code,
                        res,
                    );
                }

                const messageId = res.data?.message_id ?? '';
                const rootId = res.data?.root_id?.trim();
                const parentId = res.data?.parent_id?.trim();
                const threadId = res.data?.thread_id?.trim();
                const chatId = res.data?.chat_id;
                const createTime = res.data?.create_time;

                log.info(`${action} succeeded, message_id: ${messageId}`);
                const result: SendMessageResult = {
                    messageId,
                    raw: res,
                };
                if (rootId) result.rootId = rootId;
                if (parentId) result.parentId = parentId;
                if (threadId) result.threadId = threadId;
                if (chatId !== undefined) result.chatId = chatId;
                if (createTime !== undefined) result.createTime = createTime;
                return result;
            } catch (err) {
                if (attempt < maxAttempts && isTransientTransportError(err)) {
                    const delayMs = this.retryDelayMs * attempt;
                    log.warn(
                        `Transient error during ${action} (attempt ${attempt}/${maxAttempts}, uuid=${requestUuid}): ${String(err)}; retrying in ${delayMs}ms`,
                    );
                    await sleep(delayMs);
                    continue;
                }
                log.error(`Failed to ${action}: ${String(err)}`);
                throw NotificationError.fromLarkError(err);
            }
        }

        throw new NotificationError(`Failed to ${action}`);
    }
}
