import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { NotificationError } from '../errors';
import { type CardActionHandler, type MessageHandler } from '../event';
import { CardBuilder } from '../message';
import {
    type FeishuCardInput,
    type NotificationTransport,
    type ReceiverTarget,
    type ReplyOptions,
    type SendCardOptions,
    type SendMessageResult,
    type UploadImageResult,
} from '../types';
import { isRecord, logger } from '../../utils';
import {
    type AuthOkFrame,
    type ClientToGatewayFrame,
    type GatewayToClientFrame,
    type RpcResultFrame,
} from '../protocol';
import { GatewaySocketSession, type GatewayWebSocketLike } from './GatewaySocketSession';

const log = logger.tag('GatewayClient');

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;

/**
 * Configures a `GatewayClient` instance, including gateway endpoint, credentials, claimed chats, timeouts, and an optional WebSocket factory.
 */
export interface GatewayClientConfig {
    gatewayUrl: string;
    email: string;
    password: string;
    claimedChatIds: readonly string[];
    defaultChatId?: string | undefined;
    botOpenId?: string | undefined;
    clientId?: string | undefined;
    clientVersion?: string | undefined;
    reconnectDelayMs?: number | undefined;
    maxReconnectDelayMs?: number | undefined;
    heartbeatIntervalMs?: number | undefined;
    heartbeatTimeoutMs?: number | undefined;
    connectTimeoutMs?: number | undefined;
    rpcTimeoutMs?: number | undefined;
    webSocketFactory?: ((url: string) => GatewayWebSocketLike) | undefined;
}

/**
 * Tracks an in-flight card RPC request awaiting a matching `rpc.result` frame or timeout.
 */
interface PendingRpcEntry {
    resolve: (frame: RpcResultFrame) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

/**
 * Returns `value` when it is a finite positive number, or `fallback` otherwise.
 *
 * @param value - Optional numeric setting to validate.
 * @param fallback - Default positive value used when `value` is missing or non-positive.
 * @returns The validated positive number or `fallback`.
 */
function normalizePositive(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * WebSocket transport client implementing `NotificationTransport` by tunneling Feishu
 * events and card RPCs through a central BugRCA Feishu proxy gateway.
 */
export class GatewayClient implements NotificationTransport {
    private readonly defaultChatId: string | undefined;
    private readonly rpcTimeoutMs: number;
    private readonly session: GatewaySocketSession;
    private readonly messageHandlers = new Set<MessageHandler>();
    private readonly cardActionHandlers = new Set<CardActionHandler>();
    private readonly pendingRpcs = new Map<string, PendingRpcEntry>();
    private resolvedBotOpenId: string | undefined;

    /**
     * Creates a `GatewayClient`, validates required endpoint and credential fields, and initializes the underlying `GatewaySocketSession`.
     * Throws a `NotificationError` when `gatewayUrl`, `email`, or `password` is empty; deduplicates `claimedChatIds` and defaults `defaultChatId` to the first claimed chat.
     *
     * @param config - Gateway client configuration including URL, credentials, claimed chat IDs, and optional timeout or socket overrides.
     */
    constructor(config: GatewayClientConfig) {
        if (!config.gatewayUrl.trim()) {
            throw new NotificationError('Gateway URL must be provided');
        }
        if (!config.email.trim() || !config.password) {
            throw new NotificationError('Gateway email and password must be provided');
        }

        const claimedChatIds = [
            ...new Set(config.claimedChatIds.map((id) => id.trim()).filter(Boolean)),
        ];
        this.defaultChatId = config.defaultChatId?.trim() || claimedChatIds[0];
        this.resolvedBotOpenId = config.botOpenId?.trim() || undefined;
        this.rpcTimeoutMs = normalizePositive(config.rpcTimeoutMs, DEFAULT_RPC_TIMEOUT_MS);

        this.session = new GatewaySocketSession(
            {
                gatewayUrl: config.gatewayUrl.trim(),
                email: config.email.trim(),
                password: config.password,
                claimedChatIds,
                clientId: config.clientId?.trim() || `client_${randomUUID()}`,
                clientVersion: config.clientVersion,
                reconnectDelayMs: normalizePositive(
                    config.reconnectDelayMs,
                    DEFAULT_RECONNECT_DELAY_MS,
                ),
                maxReconnectDelayMs: normalizePositive(
                    config.maxReconnectDelayMs,
                    DEFAULT_MAX_RECONNECT_DELAY_MS,
                ),
                heartbeatIntervalMs: normalizePositive(
                    config.heartbeatIntervalMs,
                    DEFAULT_HEARTBEAT_INTERVAL_MS,
                ),
                heartbeatTimeoutMs: normalizePositive(
                    config.heartbeatTimeoutMs,
                    DEFAULT_HEARTBEAT_TIMEOUT_MS,
                ),
                connectTimeoutMs: normalizePositive(
                    config.connectTimeoutMs,
                    DEFAULT_CONNECT_TIMEOUT_MS,
                ),
                createSocket:
                    config.webSocketFactory ??
                    ((url: string) => new WebSocket(url) as GatewayWebSocketLike),
            },
            {
                onAuthOk: (frame) => this.handleAuthOk(frame),
                onFrame: (frame) => this.handleGatewayFrame(frame),
                onDisconnect: (reason) => this.rejectAllPendingRpcs(new NotificationError(reason)),
            },
        );
    }

    /**
     * Creates a new `CardBuilder` for constructing interactive Feishu card payloads.
     *
     * @returns A fresh `CardBuilder` instance.
     */
    createCard(): CardBuilder {
        return new CardBuilder();
    }

    /**
     * Returns the Feishu bot `open_id` configured locally or learned from the gateway `auth_ok` handshake.
     *
     * @returns The resolved bot `open_id`, or `undefined` if not yet known.
     */
    getBotOpenId(): string | undefined {
        return this.resolvedBotOpenId;
    }

    /**
     * Checks whether the underlying gateway WebSocket session is authenticated and open.
     *
     * @returns `true` when the session is connected; otherwise `false`.
     */
    isConnected(): boolean {
        return this.session.isConnected();
    }

    /**
     * Registers a handler invoked for inbound Feishu message events forwarded by the gateway.
     *
     * @param handler - Callback invoked with each incoming `MessageEvent`.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onMessage(handler: MessageHandler): () => void {
        this.messageHandlers.add(handler);
        return () => {
            this.messageHandlers.delete(handler);
        };
    }

    /**
     * Registers a handler invoked for inbound Feishu card action events forwarded by the gateway.
     *
     * @param handler - Callback invoked with each incoming `CardActionEvent`.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onCardAction(handler: CardActionHandler): () => void {
        this.cardActionHandlers.add(handler);
        return () => {
            this.cardActionHandlers.delete(handler);
        };
    }

    /**
     * Sends an interactive card through the gateway via an `rpc.send_card` request.
     * Falls back to `defaultChatId` when `target` is omitted and throws a `NotificationError` if the RPC fails or returns an empty result.
     *
     * @param target - Optional recipient target; defaults to the configured or first claimed `chat_id` when omitted.
     * @param card - Card payload or `CardBuilder` instance to send.
     * @param options - Optional send options such as idempotency `uuid`.
     * @returns A promise resolving to the `SendMessageResult` returned by the gateway.
     */
    async sendCard(
        target: ReceiverTarget | undefined,
        card: FeishuCardInput,
        options?: SendCardOptions,
    ): Promise<SendMessageResult> {
        const resolvedTarget =
            target ??
            (this.defaultChatId !== undefined
                ? { type: 'chat_id' as const, id: this.defaultChatId }
                : undefined);
        const payload = card instanceof CardBuilder ? card.build() : card;
        const frame: Extract<ClientToGatewayFrame, { type: 'rpc.send_card' }> = {
            type: 'rpc.send_card',
            rpcId: randomUUID(),
            card: payload,
        };
        if (resolvedTarget !== undefined) frame.target = resolvedTarget;
        if (options?.uuid !== undefined) frame.uuid = options.uuid;

        const rpcResult = await this.sendRpc(frame);
        if (!rpcResult.result) {
            throw new NotificationError('Gateway rpc.send_card returned empty result');
        }
        return rpcResult.result;
    }

    /**
     * Replies to an existing Feishu message with an interactive card via an `rpc.reply_card` request.
     * Throws a `NotificationError` if `messageId` is blank or if the gateway returns an empty result.
     *
     * @param messageId - Feishu message ID to reply to.
     * @param card - Card payload or `CardBuilder` instance to send as the reply.
     * @param options - Optional reply options such as idempotency `uuid`.
     * @returns A promise resolving to the `SendMessageResult` returned by the gateway.
     */
    async replyCard(
        messageId: string,
        card: FeishuCardInput,
        options?: ReplyOptions,
    ): Promise<SendMessageResult> {
        if (!messageId.trim()) {
            throw new NotificationError('messageId must be provided to reply');
        }
        const payload = card instanceof CardBuilder ? card.build() : card;
        const frame: Extract<ClientToGatewayFrame, { type: 'rpc.reply_card' }> = {
            type: 'rpc.reply_card',
            rpcId: randomUUID(),
            messageId,
            card: payload,
        };
        if (options?.uuid !== undefined) frame.uuid = options.uuid;

        const rpcResult = await this.sendRpc(frame);
        if (!rpcResult.result) {
            throw new NotificationError('Gateway rpc.reply_card returned empty result');
        }
        return rpcResult.result;
    }

    /**
     * Updates an existing Feishu card message in place via an `rpc.patch_card` request.
     * Throws a `NotificationError` when `messageId` is blank.
     *
     * @param messageId - Feishu message ID of the card to update.
     * @param card - Replacement card payload or `CardBuilder` instance.
     */
    async patchCard(messageId: string, card: FeishuCardInput): Promise<void> {
        if (!messageId.trim()) {
            throw new NotificationError('messageId must be provided to patchCard');
        }
        const payload = card instanceof CardBuilder ? card.build() : card;
        await this.sendRpc({
            type: 'rpc.patch_card',
            rpcId: randomUUID(),
            messageId,
            card: payload,
        });
    }

    /**
     * Uploads an image buffer to Feishu via an `rpc.upload_image` request and returns the resulting `imageKey`.
     *
     * @param imageBuffer - Raw PNG/JPEG image bytes to upload.
     * @returns A promise resolving to `{ imageKey }`.
     */
    async uploadImage(imageBuffer: Buffer): Promise<UploadImageResult> {
        if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
            throw new NotificationError('imageBuffer must be a non-empty Buffer');
        }
        const rpcResult = await this.sendRpc({
            type: 'rpc.upload_image',
            rpcId: randomUUID(),
            imageBase64: imageBuffer.toString('base64'),
            imageType: 'message',
        });
        if (!rpcResult.imageKey) {
            throw new NotificationError('Gateway rpc.upload_image returned empty imageKey');
        }
        return { imageKey: rpcResult.imageKey };
    }

    /**
     * Connects and authenticates the underlying gateway WebSocket session.
     */
    async start(): Promise<void> {
        await this.session.start();
    }

    /**
     * Rejects all pending card RPCs and closes the underlying gateway WebSocket session.
     */
    async stop(): Promise<void> {
        this.rejectAllPendingRpcs(new NotificationError('GatewayClient stopped'));
        await this.session.stop();
    }

    /**
     * Updates the cached bot `open_id` and logs session details upon receiving an `auth_ok` frame.
     *
     * @param frame - Authentication acknowledgement frame sent by the gateway.
     */
    private handleAuthOk(frame: AuthOkFrame): void {
        if (frame.botOpenId?.trim()) {
            this.resolvedBotOpenId = frame.botOpenId.trim();
        }
        log.info(
            `Authenticated with gateway as ${frame.email} (clientId=${frame.clientId}, routes=${frame.boundChatIds.join(',') || 'none'})`,
        );
    }

    /**
     * Dispatches an inbound gateway frame to the appropriate handler.
     * Stops the client on `kick`, settles pending promises on `rpc.result`, invokes message handlers on `event.message`, and runs card action handlers before replying with `event.card_action_result`.
     *
     * @param frame - Parsed frame received from the gateway server.
     */
    private async handleGatewayFrame(frame: GatewayToClientFrame): Promise<void> {
        switch (frame.type) {
            case 'kick':
                log.warn(`Kicked by gateway: ${frame.reason}`);
                this.session.markTerminalError();
                await this.stop();
                return;
            case 'rpc.result': {
                const pending = this.pendingRpcs.get(frame.rpcId);
                if (!pending) {
                    return;
                }
                this.pendingRpcs.delete(frame.rpcId);
                clearTimeout(pending.timer);
                if (frame.ok) {
                    pending.resolve(frame);
                } else {
                    pending.reject(
                        new NotificationError(
                            frame.error || 'Gateway RPC failed',
                            frame.code,
                            frame,
                        ),
                    );
                }
                return;
            }
            case 'event.message': {
                const event =
                    frame.event.botOpenId === undefined && this.resolvedBotOpenId !== undefined
                        ? { ...frame.event, botOpenId: this.resolvedBotOpenId }
                        : frame.event;
                for (const handler of this.messageHandlers) {
                    try {
                        await handler(event);
                    } catch (err) {
                        log.error(`Error in gateway message handler: ${String(err)}`);
                    }
                }
                return;
            }
            case 'event.card_action': {
                const event =
                    frame.event.botOpenId === undefined && this.resolvedBotOpenId !== undefined
                        ? { ...frame.event, botOpenId: this.resolvedBotOpenId }
                        : frame.event;
                let firstResponse: Record<string, unknown> | undefined;
                let handlerError: string | undefined;

                for (const handler of this.cardActionHandlers) {
                    try {
                        const result = await handler(event);
                        if (firstResponse === undefined && isRecord(result)) {
                            firstResponse = result;
                        }
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        log.error(`Error in gateway card action handler: ${msg}`);
                        if (handlerError === undefined) {
                            handlerError = msg;
                        }
                    }
                }

                const responseFrame: Extract<
                    ClientToGatewayFrame,
                    { type: 'event.card_action_result' }
                > = {
                    type: 'event.card_action_result',
                    callbackId: frame.callbackId,
                };
                if (firstResponse !== undefined) {
                    responseFrame.response = firstResponse;
                } else if (handlerError !== undefined) {
                    responseFrame.error = handlerError;
                }
                this.session.sendFrame(responseFrame);
                return;
            }
        }
    }

    /**
     * Sends a card RPC frame over the gateway session and awaits its matching `rpc.result` response.
     * Rejects immediately if disconnected, or with a `NotificationError` if sending fails or `rpcTimeoutMs` elapses.
     *
     * @param frame - Outbound `rpc.send_card`, `rpc.reply_card`, or `rpc.patch_card` frame.
     * @returns A promise resolving to the `SendMessageResult`, or `undefined` for RPCs without a result payload.
     */
    private sendRpc(
        frame: Extract<
            ClientToGatewayFrame,
            { type: 'rpc.send_card' | 'rpc.reply_card' | 'rpc.patch_card' | 'rpc.upload_image' }
        >,
    ): Promise<RpcResultFrame> {
        if (!this.session.isConnected()) {
            return Promise.reject(
                new NotificationError('Gateway WebSocket client is not connected'),
            );
        }

        return new Promise<RpcResultFrame>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRpcs.delete(frame.rpcId);
                reject(
                    new NotificationError(
                        `Gateway RPC ${frame.type} timed out after ${this.rpcTimeoutMs}ms`,
                    ),
                );
            }, this.rpcTimeoutMs);
            timer.unref?.();

            this.pendingRpcs.set(frame.rpcId, { resolve, reject, timer });
            try {
                if (!this.session.sendFrame(frame)) {
                    this.pendingRpcs.delete(frame.rpcId);
                    clearTimeout(timer);
                    reject(new NotificationError('Gateway WebSocket client is not connected'));
                }
            } catch (err) {
                this.pendingRpcs.delete(frame.rpcId);
                clearTimeout(timer);
                reject(NotificationError.fromLarkError(err));
            }
        });
    }

    /**
     * Clears timers and rejects every in-flight RPC promise with the given error.
     *
     * @param err - Error used to reject all pending RPC entries.
     */
    private rejectAllPendingRpcs(err: Error): void {
        for (const [rpcId, entry] of this.pendingRpcs) {
            clearTimeout(entry.timer);
            entry.reject(err);
            this.pendingRpcs.delete(rpcId);
        }
    }
}
