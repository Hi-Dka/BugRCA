import { type CardBuilder } from '../message/CardBuilder';
import { type FeishuCardPayload } from '../message/types';
import { type CardActionHandler, type MessageHandler } from '../event/types';
import {
    type ReplyOptions,
    type SendCardOptions,
    type SendMessageResult,
} from '../types/MessagePayloadTypes';
import { type ReceiverTarget } from '../types/ReceiverTypes';

export type FeishuCardInput = CardBuilder | FeishuCardPayload | Record<string, unknown> | string;

/**
 * Represents basic identity metadata for the configured Feishu bot.
 */
export interface FeishuBotInfo {
    openId: string;
    appName?: string;
}

/**
 * Represents a single email-to-Feishu `open_id` lookup result entry.
 */
export interface FeishuEmailLookupEntry {
    email: string;
    openId?: string;
}

/**
 * Result returned after uploading an image buffer to Feishu via `im.v1.image.create`.
 */
export interface UploadImageResult {
    imageKey: string;
}

/**
 * Shared Feishu notification contract implemented by both direct SDK (`NotificationClient`)
 * and gateway WebSocket (`GatewayClient`) transports.
 */
export interface NotificationTransport {
    createCard(): CardBuilder;
    sendCard(
        target: ReceiverTarget | undefined,
        card: FeishuCardInput,
        options?: SendCardOptions,
    ): Promise<SendMessageResult>;
    replyCard(
        messageId: string,
        card: FeishuCardInput,
        options?: ReplyOptions,
    ): Promise<SendMessageResult>;
    patchCard(messageId: string, card: FeishuCardInput): Promise<void>;
    uploadImage?(imageBuffer: Buffer): Promise<UploadImageResult>;
    onMessage(handler: MessageHandler): () => void;
    onCardAction(handler: CardActionHandler): () => void;
    start(): Promise<void>;
    stop(): Promise<void>;
    getBotOpenId?(): string | undefined;
}
