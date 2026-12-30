import { type WSConnectionStatus } from '@larksuiteoapi/node-sdk';
import { logger } from '@bugrca/shared';
import {
    CardBuilder,
    type BotAddedHandler,
    type CardActionHandler,
    type FeishuBotInfo,
    type FeishuCardInput,
    type FeishuEmailLookupEntry,
    type MessageHandler,
    type NotificationTransport,
    type ReceiverTarget,
    type ReplyOptions,
    type SendCardOptions,
    type SendMessageResult,
    type UploadImageResult,
} from '@bugrca/shared';
import { EventReceiver } from './EventReceiver';
import { LarkManager } from './LarkManager';
import { type NotificationConfig } from './NotificationConfig';
import { BotApi } from './modules/BotApi';
import { ChatApi } from './modules/ChatApi';
import { ContactApi } from './modules/ContactApi';
import { ImageApi } from './modules/ImageApi';
import { MessageApi } from './modules/MessageApi';

const log = logger.tag('NotificationClient');

/**
 * Provides a high-level Feishu notification client implementing `NotificationTransport` over the direct Lark SDK.
 * Coordinates card messaging, bot/chat/contact APIs, and WebSocket event reception through a shared `LarkManager`.
 */
export class NotificationClient implements NotificationTransport {
    private readonly larkManager: LarkManager;
    private readonly messageApi: MessageApi;
    private readonly botApi: BotApi;
    private readonly chatApi: ChatApi;
    private readonly contactApi: ContactApi;
    private readonly imageApi: ImageApi;
    private readonly eventReceiver: EventReceiver;

    /**
     * Creates a new `NotificationClient` and initializes its underlying SDK manager, API modules, and event receiver.
     *
     * @param config - Feishu notification configuration passed to `LarkManager`.
     */
    constructor(config: NotificationConfig) {
        this.larkManager = new LarkManager(config);
        this.messageApi = new MessageApi(this.larkManager);
        this.botApi = new BotApi(this.larkManager);
        this.chatApi = new ChatApi(this.larkManager);
        this.contactApi = new ContactApi(this.larkManager);
        this.imageApi = new ImageApi(this.larkManager);
        this.eventReceiver = new EventReceiver(this.larkManager);

        log.info('NotificationClient initialized');
    }

    /**
     * Creates a new fluent `CardBuilder` instance for constructing interactive Feishu cards.
     *
     * @returns A fresh `CardBuilder` instance.
     */
    createCard(): CardBuilder {
        return new CardBuilder();
    }

    /**
     * Sends an interactive card message to the specified recipient target or configured default receiver.
     * Builds the card payload automatically when `card` is a `CardBuilder` instance.
     *
     * @param target - Optional recipient target; falls back to configured default receiver when undefined.
     * @param card - Interactive card content as a `CardBuilder`, payload object, or raw JSON string.
     * @param options - Optional send options such as an idempotency UUID.
     * @returns A promise resolving to the `SendMessageResult` returned by Feishu.
     */
    async sendCard(
        target: ReceiverTarget | undefined,
        card: FeishuCardInput,
        options?: SendCardOptions,
    ): Promise<SendMessageResult> {
        const payload = card instanceof CardBuilder ? card.build() : card;
        return this.messageApi.sendCard(target, payload, options);
    }

    /**
     * Replies to an existing Feishu message with an interactive card.
     * Builds the card payload automatically when `card` is a `CardBuilder` instance.
     *
     * @param messageId - Feishu message ID to reply to.
     * @param card - Interactive card content as a `CardBuilder`, payload object, or raw JSON string.
     * @param options - Optional reply options such as an idempotency UUID.
     * @returns A promise resolving to the `SendMessageResult` returned by Feishu.
     */
    async replyCard(
        messageId: string,
        card: FeishuCardInput,
        options?: ReplyOptions,
    ): Promise<SendMessageResult> {
        const payload = card instanceof CardBuilder ? card.build() : card;
        return this.messageApi.replyCard(messageId, payload, options);
    }

    /**
     * Uploads an image buffer to Feishu via `im.v1.image.create` and returns the resulting `imageKey`.
     *
     * @param imageBuffer - Raw PNG/JPEG image bytes.
     * @param imageType - Optional Feishu image purpose (`'message'` or `'avatar'`).
     * @returns A promise resolving to `{ imageKey }`.
     */
    async uploadImage(
        imageBuffer: Buffer,
        imageType: 'message' | 'avatar' = 'message',
    ): Promise<UploadImageResult> {
        return this.imageApi.uploadImage(imageBuffer, imageType);
    }

    /**
     * Updates an existing interactive card message in place.
     * Builds the card payload automatically when `card` is a `CardBuilder` instance.
     *
     * @param messageId - Feishu message ID of the card to update.
     * @param card - Updated interactive card content as a `CardBuilder`, payload object, or raw JSON string.
     */
    async patchCard(messageId: string, card: FeishuCardInput): Promise<void> {
        const payload = card instanceof CardBuilder ? card.build() : card;
        await this.messageApi.patchCard(messageId, payload);
    }

    /**
     * Registers a handler for incoming Feishu message events.
     *
     * @param handler - Callback invoked when a message event is received.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onMessage(handler: MessageHandler): () => void {
        return this.eventReceiver.onMessage(handler);
    }

    /**
     * Registers a handler for interactive card action callback events.
     *
     * @param handler - Callback invoked when a user interacts with a card action.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onCardAction(handler: CardActionHandler): () => void {
        return this.eventReceiver.onCardAction(handler);
    }

    /**
     * Registers a handler for events fired when the bot is added to a chat.
     *
     * @param handler - Callback invoked when a bot-added event is received.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onBotAdded(handler: BotAddedHandler): () => void {
        return this.eventReceiver.onBotAdded(handler);
    }

    /**
     * Resolves the current Feishu bot's metadata such as its `openId` and optional `appName`.
     *
     * @param options - Optional lookup options; set `forceRefresh` to bypass cached bot info.
     * @returns A promise resolving to the `FeishuBotInfo` metadata.
     */
    async resolveBotInfo(options?: { forceRefresh?: boolean | undefined }): Promise<FeishuBotInfo> {
        return this.botApi.resolveBotInfo(options);
    }

    /**
     * Removes the bot from the specified Feishu group chat.
     *
     * @param chatId - Feishu group `chat_id` to leave.
     */
    async leaveGroup(chatId: string): Promise<void> {
        return this.chatApi.leaveGroup(chatId);
    }

    /**
     * Looks up Feishu user open IDs corresponding to the given email addresses.
     *
     * @param emails - List of email addresses to resolve via the Feishu contact API.
     * @returns A promise resolving to an array of `FeishuEmailLookupEntry` results.
     */
    async lookupUserIdsByEmails(emails: readonly string[]): Promise<FeishuEmailLookupEntry[]> {
        return this.contactApi.lookupUserIdsByEmails(emails);
    }

    /**
     * Starts the underlying WebSocket event receiver to begin listening for Feishu events.
     */
    async start(): Promise<void> {
        return this.eventReceiver.start();
    }

    /**
     * Stops the underlying WebSocket event receiver and closes its connection.
     */
    async stop(): Promise<void> {
        return this.eventReceiver.stop();
    }

    /**
     * Reports whether the underlying event receiver is currently running.
     *
     * @returns `true` if the event receiver is running, otherwise `false`.
     */
    isRunning(): boolean {
        return this.eventReceiver.isRunning();
    }

    /**
     * Returns the current Feishu WebSocket connection status from the event receiver.
     *
     * @returns The current `WSConnectionStatus`.
     */
    getConnectionStatus(): WSConnectionStatus {
        return this.eventReceiver.getConnectionStatus();
    }

    /**
     * Returns the resolved notification configuration used by this client.
     *
     * @returns The `NotificationConfig` stored in `LarkManager`.
     */
    getConfig(): NotificationConfig {
        return this.larkManager.getConfig();
    }
}
