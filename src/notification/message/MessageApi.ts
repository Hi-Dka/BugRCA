import { randomUUID } from 'node:crypto';
import { isRecord } from '../../utils';
import { logger } from '../../utils/logger';
import { type LarkManager } from '../client/LarkManager';
import { type ReceiverTarget, resolveDefaultReceiverTarget } from '../types/ReceiverTypes';
import type {
    MessageType,
    ReplyOptions,
    SendCardOptions,
    SendMessageResult,
    SendTextOptions,
} from '../types/MessagePayloadTypes';
import { NotificationError } from '../errors/NotificationError';
import { type FeishuCardPayload } from './types';

const log = logger.tag('MessageApi');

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

export interface MessageRetryOptions {
    maxRetries?: number | undefined;
    retryDelayMs?: number | undefined;
}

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
    const message = err instanceof Error ? err.message : isRecord(err) ? String(err['message'] ?? '') : String(err);
    return TRANSIENT_MESSAGE_PATTERN.test(message);
}

function sleep(ms: number): Promise<void> {
    if (ms <= 0) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

export class MessageApi {
    private readonly maxRetries: number;
    private readonly retryDelayMs: number;

    constructor(
        private readonly larkManager: LarkManager,
        retryOptions?: MessageRetryOptions,
    ) {
        this.maxRetries = retryOptions?.maxRetries ?? DEFAULT_MAX_RETRIES;
        this.retryDelayMs = retryOptions?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    }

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

    async sendText(
        target: ReceiverTarget | undefined,
        text: string,
        options?: SendTextOptions,
    ): Promise<SendMessageResult> {
        const resolved = this.resolveTarget(target);
        const content = JSON.stringify({ text });

        return this.createMessage(resolved, 'text', content, options?.uuid);
    }

    async sendCard(
        target: ReceiverTarget | undefined,
        card: FeishuCardPayload | Record<string, unknown> | string,
        options?: SendCardOptions,
    ): Promise<SendMessageResult> {
        const resolved = this.resolveTarget(target);
        const content = typeof card === 'string' ? card : JSON.stringify(card);

        return this.createMessage(resolved, 'interactive', content, options?.uuid);
    }

    async replyText(
        messageId: string,
        text: string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult> {
        if (!messageId) {
            throw new NotificationError('messageId must be provided to reply');
        }
        const content = JSON.stringify({ text });
        return this.replyMessage(messageId, 'text', content, options?.uuid);
    }

    async replyCard(
        messageId: string,
        card: FeishuCardPayload | Record<string, unknown> | string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult> {
        if (!messageId) {
            throw new NotificationError('messageId must be provided to reply');
        }
        const content = typeof card === 'string' ? card : JSON.stringify(card);
        return this.replyMessage(messageId, 'interactive', content, options?.uuid);
    }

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

    private async createMessage(
        target: ReceiverTarget,
        msgType: MessageType,
        content: string,
        uuid?: string | undefined,
    ): Promise<SendMessageResult> {
        const client = this.larkManager.getClient();
        const requestUuid = uuid ?? randomUUID();
        log.debug(`Sending ${msgType} message to ${target.type}:${target.id}`);

        return this.executeMessageRequest('send message', requestUuid, () =>
            client.im.message.create({
                params: {
                    receive_id_type: target.type,
                },
                data: {
                    receive_id: target.id,
                    msg_type: msgType,
                    content,
                    uuid: requestUuid,
                },
            }),
        );
    }

    private async replyMessage(
        messageId: string,
        msgType: MessageType,
        content: string,
        uuid?: string | undefined,
    ): Promise<SendMessageResult> {
        const client = this.larkManager.getClient();
        const requestUuid = uuid ?? randomUUID();
        log.debug(`Replying ${msgType} to message_id: ${messageId}`);

        return this.executeMessageRequest('reply message', requestUuid, () =>
            client.im.message.reply({
                path: {
                    message_id: messageId,
                },
                data: {
                    msg_type: msgType,
                    content,
                    uuid: requestUuid,
                },
            }),
        );
    }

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
