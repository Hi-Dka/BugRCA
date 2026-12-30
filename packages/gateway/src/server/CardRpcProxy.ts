import { randomUUID } from 'node:crypto';
import { type CardActionEvent, type MessageEvent } from '@bugrca/shared';
import { type ForwardGroupMessageResult, type GatewayFeishuAdapter } from '../control';
import {
    type CardActionResultFrame,
    type RpcPatchCardFrame,
    type RpcReplyCardFrame,
    type RpcSendCardFrame,
    type RpcUploadImageFrame,
    type UploadImageResult,
} from '@bugrca/shared';
import { type GatewayStore, type GroupBindingRecord } from '../store';
import { type AuthenticatedClientSession, type WsSessionHub } from './WsSessionHub';

const MAX_TRACKED_INBOUND_MESSAGE_IDS = 10_000;
const MAX_UPLOAD_IMAGE_BYTES = 5 * 1024 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Tracks a forwarded Feishu `card.action.trigger` callback awaiting a client's `event.card_action_result` frame or timeout.
 */
interface PendingCardCallback {
    callbackId: string;
    session: AuthenticatedClientSession;
    timer: ReturnType<typeof setTimeout>;
    resolve: (response: Record<string, unknown> | undefined) => void;
}

/**
 * Extends `GatewayFeishuAdapter` with `replyCard` and `sendCard` overloads that accept an optional idempotency `uuid` option.
 */
export interface RpcFeishuClient extends GatewayFeishuAdapter {
    replyCard(
        messageId: string,
        card: Parameters<GatewayFeishuAdapter['replyCard']>[1],
        options?: { uuid?: string | undefined },
    ): ReturnType<GatewayFeishuAdapter['replyCard']>;
    sendCard(
        target: Parameters<GatewayFeishuAdapter['sendCard']>[0],
        card: Parameters<GatewayFeishuAdapter['sendCard']>[1],
        options?: { uuid?: string | undefined },
    ): ReturnType<GatewayFeishuAdapter['sendCard']>;
    uploadImage?(
        imageBuffer: Buffer,
        imageType?: 'message' | 'avatar',
    ): Promise<UploadImageResult>;
}

/**
 * Proxies authorized outbound card RPCs (`send`/`reply`/`patch`) from connected clients
 * to Feishu and correlates synchronous `card.action.trigger` callbacks within timeout.
 */
export class CardRpcProxy {
    private readonly pendingCallbacks = new Map<string, PendingCardCallback>();
    private readonly inboundChatByMessageId = new Map<string, string>();
    private timeoutCount = 0;

    /**
     * Creates a `CardRpcProxy` backed by the Feishu client, gateway store, and card action callback timeout.
     *
     * @param feishuClient - Feishu client used to execute outbound card send, reply, and patch calls.
     * @param store - Gateway store used to verify group bindings and record or look up outbound messages.
     * @param cardActionTimeoutMs - Maximum milliseconds to wait for a client to respond to a forwarded card action.
     */
    constructor(
        private readonly feishuClient: RpcFeishuClient,
        private readonly store: GatewayStore,
        private readonly cardActionTimeoutMs: number,
    ) {}

    /**
     * Returns the cumulative number of forwarded card action callbacks that timed out waiting for a client response.
     *
     * @returns The total card action timeout count.
     */
    getTimeoutCount(): number {
        return this.timeoutCount;
    }

    /**
     * Forwards an inbound Feishu group message event to the online client session serving the bound chat.
     * Records the message-to-chat mapping for subsequent reply authorization, or returns an `offline` result when no client is connected.
     *
     * @param hub - Session hub used to locate the target session and send frames.
     * @param binding - Group binding record identifying the destination `chatId`.
     * @param event - Inbound Feishu message event to forward.
     * @returns A `ForwardGroupMessageResult` indicating whether the event was delivered or the client was offline.
     */
    forwardGroupMessage(
        hub: WsSessionHub,
        binding: GroupBindingRecord,
        event: MessageEvent,
    ): ForwardGroupMessageResult {
        const session = hub.getSessionForChat(binding.chatId);
        if (!session) {
            return { delivered: false, reason: 'offline' };
        }
        this.trackInboundMessageChat(event.messageId, binding.chatId);
        hub.sendFrame(session.ws, {
            type: 'event.message',
            event,
        });
        return { delivered: true };
    }

    /**
     * Forwards an inbound Feishu card action event to the online client session and awaits its callback response.
     * Returns a warning toast immediately if the client is offline, or an info toast and increments the timeout counter if the client does not reply within `cardActionTimeoutMs`.
     *
     * @param hub - Session hub used to locate the target session and send frames.
     * @param binding - Group binding record identifying the destination `chatId`.
     * @param event - Inbound Feishu card action event to forward.
     * @returns A promise resolving to the card callback response payload or toast object, or `undefined`.
     */
    forwardGroupCardAction(
        hub: WsSessionHub,
        binding: GroupBindingRecord,
        event: CardActionEvent,
    ): Promise<Record<string, unknown> | undefined> {
        const session = hub.getSessionForChat(binding.chatId);
        if (!session) {
            return Promise.resolve({
                toast: {
                    type: 'warning',
                    content: '本地 BugRCA 客户端当前离线，无法执行该操作',
                },
            });
        }

        const callbackId = randomUUID();
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (this.pendingCallbacks.delete(callbackId)) {
                    session.pendingCallbacks.delete(callbackId);
                    this.timeoutCount += 1;
                    resolve({
                        toast: {
                            type: 'info',
                            content: '客户端响应超时，请稍后确认操作结果',
                        },
                    });
                }
            }, this.cardActionTimeoutMs);
            timer.unref?.();

            this.pendingCallbacks.set(callbackId, {
                callbackId,
                session,
                timer,
                resolve,
            });
            session.pendingCallbacks.add(callbackId);

            hub.sendFrame(session.ws, {
                type: 'event.card_action',
                callbackId,
                event,
            });
        });
    }

    /**
     * Resolves a pending card action callback with the response or error returned by the owning client session.
     * Ignores unknown callback IDs or frames sent by a session other than the callback owner.
     *
     * @param session - Authenticated client session that sent the result frame.
     * @param frame - Card action result frame containing `callbackId` and optional `response` or `error`.
     */
    resolveCardActionResult(
        session: AuthenticatedClientSession,
        frame: CardActionResultFrame,
    ): void {
        const pending = this.pendingCallbacks.get(frame.callbackId);
        if (!pending || pending.session !== session) {
            return;
        }
        clearTimeout(pending.timer);
        this.pendingCallbacks.delete(frame.callbackId);
        session.pendingCallbacks.delete(frame.callbackId);
        if (frame.error && !frame.response) {
            pending.resolve({
                toast: {
                    type: 'warning',
                    content: frame.error,
                },
            });
        } else {
            pending.resolve(frame.response);
        }
    }

    /**
     * Cancels and resolves all pending card action callbacks belonging to a disconnecting client session with a disconnect warning toast.
     *
     * @param session - Client session whose pending callbacks should be aborted.
     */
    abortCallbacksForSession(session: AuthenticatedClientSession): void {
        for (const callbackId of Array.from(session.pendingCallbacks)) {
            const pending = this.pendingCallbacks.get(callbackId);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingCallbacks.delete(callbackId);
                pending.resolve({
                    toast: {
                        type: 'warning',
                        content: '本地 BugRCA 客户端已断开连接',
                    },
                });
            }
        }
        session.pendingCallbacks.clear();
    }

    /**
     * Cancels and resolves all pending card action callbacks across all sessions with a shutdown warning toast.
     */
    abortAllForShutdown(): void {
        for (const callback of Array.from(this.pendingCallbacks.values())) {
            clearTimeout(callback.timer);
            this.pendingCallbacks.delete(callback.callbackId);
            callback.resolve({
                toast: {
                    type: 'warning',
                    content: '网关正在关闭，请稍后重试',
                },
            });
        }
    }

    /**
     * Handles a client `rpc.send_card` request after verifying that the target is a claimed and owned `chat_id`.
     * Records sent message metadata in the store and replies with an `rpc.result` frame containing either the send result or a 403/500 error.
     *
     * @param hub - Session hub used to send the `rpc.result` frame.
     * @param session - Authenticated client session issuing the RPC.
     * @param frame - Inbound `rpc.send_card` frame.
     */
    async handleRpcSendCard(
        hub: WsSessionHub,
        session: AuthenticatedClientSession,
        frame: RpcSendCardFrame,
    ): Promise<void> {
        if (
            frame.target?.type !== 'chat_id' ||
            !this.isChatAuthorizedForSession(session, frame.target.id)
        ) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 403,
                error: 'Forbidden outbound target: clients may only send cards to their claimed group chat_id',
            });
            return;
        }

        try {
            const sent = await this.feishuClient.sendCard(
                frame.target,
                frame.card,
                frame.uuid !== undefined ? { uuid: frame.uuid } : undefined,
            );
            if (sent.messageId) {
                this.store.recordOutboundMessage({
                    messageId: sent.messageId,
                    chatId: sent.chatId ?? frame.target.id,
                    rootId: sent.rootId,
                    threadId: sent.threadId,
                    email: session.email,
                    clientId: session.clientId,
                    source: 'client',
                });
            }
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: true,
                result: sent,
            });
        } catch (err) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 500,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    /**
     * Handles a client `rpc.reply_card` request after verifying that the replied-to message belongs to a claimed and owned group.
     * Resolves the target chat from tracked inbound messages or stored outbound messages, records the reply in the store, and sends an `rpc.result` frame.
     *
     * @param hub - Session hub used to send the `rpc.result` frame.
     * @param session - Authenticated client session issuing the RPC.
     * @param frame - Inbound `rpc.reply_card` frame.
     */
    async handleRpcReplyCard(
        hub: WsSessionHub,
        session: AuthenticatedClientSession,
        frame: RpcReplyCardFrame,
    ): Promise<void> {
        const inboundChatId = this.inboundChatByMessageId.get(frame.messageId);
        const outbound =
            inboundChatId === undefined
                ? this.store.findOutboundMessage(frame.messageId)
                : undefined;
        const targetChatId =
            inboundChatId ??
            (outbound && outbound.email === session.email ? outbound.chatId : undefined);

        if (!this.isChatAuthorizedForSession(session, targetChatId)) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 403,
                error: 'Forbidden reply target: messageId does not belong to claimed group',
            });
            return;
        }

        try {
            const sent = await this.feishuClient.replyCard(
                frame.messageId,
                frame.card,
                frame.uuid !== undefined ? { uuid: frame.uuid } : undefined,
            );
            if (sent.messageId) {
                this.store.recordOutboundMessage({
                    messageId: sent.messageId,
                    chatId: sent.chatId ?? targetChatId,
                    rootId: sent.rootId ?? frame.messageId,
                    threadId: sent.threadId,
                    email: session.email,
                    clientId: session.clientId,
                    source: 'client',
                });
            }
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: true,
                result: sent,
            });
        } catch (err) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 500,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    /**
     * Handles a client `rpc.patch_card` request after verifying that the target card was sent by the same account in a claimed and owned group.
     * Sends an `rpc.result` frame indicating success or a 403/500 error.
     *
     * @param hub - Session hub used to send the `rpc.result` frame.
     * @param session - Authenticated client session issuing the RPC.
     * @param frame - Inbound `rpc.patch_card` frame.
     */
    async handleRpcPatchCard(
        hub: WsSessionHub,
        session: AuthenticatedClientSession,
        frame: RpcPatchCardFrame,
    ): Promise<void> {
        const outbound = this.store.findOutboundMessage(frame.messageId);
        if (
            !outbound ||
            outbound.email !== session.email ||
            !this.isChatAuthorizedForSession(session, outbound.chatId)
        ) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 403,
                error: 'Forbidden patch target: card does not belong to claimed group',
            });
            return;
        }

        try {
            await this.feishuClient.patchCard(frame.messageId, frame.card);
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: true,
            });
        } catch (err) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 500,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    /**
     * Handles a client `rpc.upload_image` request, validating the base64 payload and byte size before uploading via Feishu `im.v1.image.create`.
     *
     * @param hub - Session hub used to send the `rpc.result` frame.
     * @param session - Authenticated client session issuing the RPC.
     * @param frame - Inbound `rpc.upload_image` frame carrying `imageBase64`.
     */
    async handleRpcUploadImage(
        hub: WsSessionHub,
        session: AuthenticatedClientSession,
        frame: RpcUploadImageFrame,
    ): Promise<void> {
        if (typeof this.feishuClient.uploadImage !== 'function') {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 501,
                error: 'Gateway Feishu adapter does not support image upload',
            });
            return;
        }

        const cleaned = frame.imageBase64.replace(/\s+/g, '');
        if (
            cleaned.length === 0 ||
            cleaned.length % 4 !== 0 ||
            !BASE64_PATTERN.test(cleaned)
        ) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 400,
                error: 'Invalid base64 image payload',
            });
            return;
        }

        const buffer = Buffer.from(cleaned, 'base64');
        if (buffer.length === 0 || buffer.length > MAX_UPLOAD_IMAGE_BYTES) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 400,
                error: `Image payload size (${buffer.length} bytes) exceeds allowed limit (${MAX_UPLOAD_IMAGE_BYTES} bytes)`,
            });
            return;
        }

        try {
            const uploaded = await this.feishuClient.uploadImage(
                buffer,
                frame.imageType ?? 'message',
            );
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: true,
                imageKey: uploaded.imageKey,
            });
        } catch (err) {
            hub.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 500,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    /**
     * Checks whether a `chatId` is both claimed by `session` and bound to the session's account email in the store.
     *
     * @param session - Authenticated client session to authorize.
     * @param chatId - Optional Feishu group chat ID to verify.
     * @returns `true` if `chatId` is a non-empty string authorized for `session`; otherwise `false`.
     */
    private isChatAuthorizedForSession(
        session: AuthenticatedClientSession,
        chatId: string | undefined,
    ): chatId is string {
        if (!chatId || !session.claimedChatIds.has(chatId)) {
            return false;
        }
        const binding = this.store.getGroupBinding(chatId);
        return binding !== undefined && binding.email === session.email;
    }

    /**
     * Records the group chat ID associated with an inbound message ID, evicting the oldest entry when the cap is exceeded.
     *
     * @param messageId - Inbound Feishu message ID.
     * @param chatId - Feishu group chat ID where the message was received.
     */
    private trackInboundMessageChat(messageId: string, chatId: string): void {
        this.inboundChatByMessageId.set(messageId, chatId);
        if (this.inboundChatByMessageId.size > MAX_TRACKED_INBOUND_MESSAGE_IDS) {
            const oldestKey = this.inboundChatByMessageId.keys().next().value;
            if (oldestKey !== undefined) {
                this.inboundChatByMessageId.delete(oldestKey);
            }
        }
    }
}
