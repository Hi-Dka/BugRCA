import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
    type ClientToGatewayFrame,
    parseGatewayToClientFrame,
    type AuthOkFrame,
} from '../../gateway/protocol';
import { isRecord, logger } from '../../utils';
import { NotificationError } from '../errors/NotificationError';
import { type CardActionHandler, type MessageHandler } from '../event/types';
import { CardBuilder } from '../message/CardBuilder';
import { type FeishuCardPayload } from '../message/types';
import { type ReplyOptions, type SendCardOptions, type SendMessageResult } from '../types/MessagePayloadTypes';
import { type ReceiverTarget } from '../types/ReceiverTypes';

const log = logger.tag('GatewayNotificationClient');

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;

export interface GatewayWebSocketLike {
    readonly readyState: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    terminate?(): void;
    on(event: 'open', listener: () => void): void;
    on(event: 'message', listener: (data: WebSocket.RawData) => void): void;
    on(event: 'close', listener: (code: number, reason: Buffer) => void): void;
    on(event: 'error', listener: (err: Error) => void): void;
    removeAllListeners?(): void;
}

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

interface PendingRpcEntry {
    resolve: (result: SendMessageResult | undefined) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

function rawDataToString(data: WebSocket.RawData): string {
    if (typeof data === 'string') {
        return data;
    }
    if (Buffer.isBuffer(data)) {
        return data.toString('utf8');
    }
    if (Array.isArray(data)) {
        return Buffer.concat(data).toString('utf8');
    }
    return Buffer.from(data).toString('utf8');
}

function normalizePositive(value: number | undefined, fallback: number): number {
    if (value !== undefined && Number.isFinite(value) && value > 0) {
        return value;
    }
    return fallback;
}

/**
 * WebSocket client adapter implementing BugRCA's Feishu notification contract by tunneling
 * events and outbound card RPCs through a central BugRCA Feishu proxy gateway.
 */
export class GatewayNotificationClient {
    private readonly gatewayUrl: string;
    private readonly email: string;
    private readonly password: string;
    private readonly claimedChatIds: string[];
    private readonly defaultChatId: string | undefined;
    private readonly clientId: string;
    private readonly clientVersion: string | undefined;
    private readonly reconnectDelayMs: number;
    private readonly maxReconnectDelayMs: number;
    private readonly heartbeatIntervalMs: number;
    private readonly heartbeatTimeoutMs: number;
    private readonly connectTimeoutMs: number;
    private readonly rpcTimeoutMs: number;
    private readonly createSocket: (url: string) => GatewayWebSocketLike;

    private readonly messageHandlers = new Set<MessageHandler>();
    private readonly cardActionHandlers = new Set<CardActionHandler>();
    private readonly pendingRpcs = new Map<string, PendingRpcEntry>();

    private socket: GatewayWebSocketLike | undefined;
    private running = false;
    private stopping = false;
    private terminalAuthError = false;
    private startPromise: Promise<void> | undefined;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private reconnectAttempts = 0;
    private lastInboundAt = 0;
    private resolvedBotOpenId: string | undefined;

    constructor(config: GatewayClientConfig) {
        if (!config.gatewayUrl.trim()) {
            throw new NotificationError('Gateway URL must be provided');
        }
        if (!config.email.trim() || !config.password) {
            throw new NotificationError('Gateway email and password must be provided');
        }
        this.gatewayUrl = config.gatewayUrl.trim();
        this.email = config.email.trim();
        this.password = config.password;
        this.claimedChatIds = [...new Set(config.claimedChatIds.map((id) => id.trim()).filter(Boolean))];
        this.defaultChatId = config.defaultChatId?.trim() || this.claimedChatIds[0];
        this.resolvedBotOpenId = config.botOpenId?.trim() || undefined;
        this.clientId = config.clientId?.trim() || `client_${randomUUID()}`;
        this.clientVersion = config.clientVersion;
        this.reconnectDelayMs = normalizePositive(config.reconnectDelayMs, DEFAULT_RECONNECT_DELAY_MS);
        this.maxReconnectDelayMs = normalizePositive(
            config.maxReconnectDelayMs,
            DEFAULT_MAX_RECONNECT_DELAY_MS,
        );
        this.heartbeatIntervalMs = normalizePositive(
            config.heartbeatIntervalMs,
            DEFAULT_HEARTBEAT_INTERVAL_MS,
        );
        this.heartbeatTimeoutMs = normalizePositive(
            config.heartbeatTimeoutMs,
            DEFAULT_HEARTBEAT_TIMEOUT_MS,
        );
        this.connectTimeoutMs = normalizePositive(config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
        this.rpcTimeoutMs = normalizePositive(config.rpcTimeoutMs, DEFAULT_RPC_TIMEOUT_MS);
        this.createSocket =
            config.webSocketFactory ?? ((url: string) => new WebSocket(url) as GatewayWebSocketLike);
    }

    createCard(): CardBuilder {
        return new CardBuilder();
    }

    getBotOpenId(): string | undefined {
        return this.resolvedBotOpenId;
    }

    isConnected(): boolean {
        return this.running && this.socket?.readyState === WebSocket.OPEN;
    }

    onMessage(handler: MessageHandler): () => void {
        this.messageHandlers.add(handler);
        return () => {
            this.messageHandlers.delete(handler);
        };
    }

    onCardAction(handler: CardActionHandler): () => void {
        this.cardActionHandlers.add(handler);
        return () => {
            this.cardActionHandlers.delete(handler);
        };
    }

    async sendCard(
        target: ReceiverTarget | undefined,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: SendCardOptions,
    ): Promise<SendMessageResult> {
        const resolvedTarget =
            target ??
            (this.defaultChatId !== undefined
                ? { type: 'chat_id' as const, id: this.defaultChatId }
                : undefined);
        const payload = card instanceof CardBuilder ? card.build() : card;
        const result = await this.sendRpc({
            type: 'rpc.send_card',
            rpcId: randomUUID(),
            card: payload,
            ...(resolvedTarget !== undefined && { target: resolvedTarget }),
            ...(options?.uuid !== undefined && { uuid: options.uuid }),
        });
        if (!result) {
            throw new NotificationError('Gateway rpc.send_card returned empty result');
        }
        return result;
    }

    async replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult> {
        if (!messageId.trim()) {
            throw new NotificationError('messageId must be provided to reply');
        }
        const payload = card instanceof CardBuilder ? card.build() : card;
        const result = await this.sendRpc({
            type: 'rpc.reply_card',
            rpcId: randomUUID(),
            messageId,
            card: payload,
            ...(options?.uuid !== undefined && { uuid: options.uuid }),
        });
        if (!result) {
            throw new NotificationError('Gateway rpc.reply_card returned empty result');
        }
        return result;
    }

    async patchCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<void> {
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

    async start(): Promise<void> {
        if (this.running) {
            return;
        }
        if (this.startPromise) {
            return this.startPromise;
        }
        this.stopping = false;
        this.terminalAuthError = false;
        this.startPromise = this.connectAndAuthenticate();
        try {
            await this.startPromise;
        } finally {
            this.startPromise = undefined;
        }
    }

    async stop(): Promise<void> {
        this.stopping = true;
        this.running = false;
        this.clearTimers();
        this.rejectAllPendingRpcs(new NotificationError('GatewayNotificationClient stopped'));

        const active = this.socket;
        this.socket = undefined;
        if (active) {
            active.removeAllListeners?.();
            try {
                active.close(1000, 'client shutdown');
            } catch {
                active.terminate?.();
            }
        }
    }

    private connectAndAuthenticate(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const ws = this.createSocket(this.gatewayUrl);
            this.socket = ws;

            const connectTimer = setTimeout(() => {
                if (settled) {
                    return;
                }
                settled = true;
                ws.removeAllListeners?.();
                try {
                    ws.terminate?.();
                } catch {
                    ws.close();
                }
                if (this.socket === ws) {
                    this.socket = undefined;
                }
                reject(new NotificationError(`Gateway connection timed out (${this.connectTimeoutMs}ms)`));
            }, this.connectTimeoutMs);
            connectTimer.unref?.();

            const failConnect = (err: Error): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(connectTimer);
                ws.removeAllListeners?.();
                if (this.socket === ws) {
                    this.socket = undefined;
                }
                reject(err);
            };

            ws.on('open', () => {
                this.lastInboundAt = Date.now();
                this.sendFrame(ws, {
                    type: 'auth',
                    email: this.email,
                    password: this.password,
                    claimedChatIds: this.claimedChatIds,
                    clientId: this.clientId,
                    ...(this.clientVersion !== undefined && { clientVersion: this.clientVersion }),
                });
            });

            ws.on('message', (rawData) => {
                this.lastInboundAt = Date.now();
                const frame = parseGatewayToClientFrame(rawDataToString(rawData));
                if (!frame) {
                    return;
                }

                if (!settled) {
                    if (frame.type === 'auth_ok') {
                        settled = true;
                        clearTimeout(connectTimer);
                        this.handleAuthOk(frame);
                        this.attachActiveListeners(ws);
                        resolve();
                        return;
                    }
                    if (frame.type === 'auth_error') {
                        this.terminalAuthError = true;
                        const statusCode =
                            frame.code === 'ROUTE_CONFLICT'
                                ? 409
                                : frame.code === 'FORBIDDEN'
                                  ? 403
                                  : 401;
                        failConnect(new NotificationError(frame.message, statusCode, frame));
                        try {
                            ws.close(4001, frame.message);
                        } catch {
                            ws.terminate?.();
                        }
                        return;
                    }
                }

                void this.handleGatewayFrame(frame);
            });

            ws.on('error', (err) => {
                if (!settled) {
                    failConnect(new NotificationError(`Gateway WebSocket error: ${err.message}`));
                    return;
                }
                log.warn(`Gateway WebSocket error: ${err.message}`);
            });

            ws.on('close', (code, reasonBuf) => {
                const reason = reasonBuf.toString('utf8');
                if (!settled) {
                    failConnect(
                        new NotificationError(
                            `Gateway connection closed before auth (${code}${reason ? `: ${reason}` : ''})`,
                        ),
                    );
                    return;
                }
                this.handleDisconnect(ws, code, reason);
            });
        });
    }

    private handleAuthOk(frame: AuthOkFrame): void {
        this.running = true;
        this.reconnectAttempts = 0;
        if (frame.botOpenId?.trim()) {
            this.resolvedBotOpenId = frame.botOpenId.trim();
        }
        this.startHeartbeat(this.socket!);
        log.info(
            `Authenticated with gateway as ${frame.email} (clientId=${frame.clientId}, routes=${frame.boundChatIds.join(',') || 'none'})`,
        );
    }

    private attachActiveListeners(ws: GatewayWebSocketLike): void {
        // Message/error/close listeners are already attached inside connectAndAuthenticate;
        // once settled, this ensures heartbeat state stays synchronized with `ws`.
        void ws;
    }

    private startHeartbeat(ws: GatewayWebSocketLike): void {
        this.clearHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            if (this.stopping || this.socket !== ws || ws.readyState !== WebSocket.OPEN) {
                return;
            }
            if (Date.now() - this.lastInboundAt > this.heartbeatTimeoutMs) {
                log.warn(`Gateway heartbeat timed out after ${this.heartbeatTimeoutMs}ms; terminating socket`);
                try {
                    ws.terminate?.();
                } catch {
                    ws.close();
                }
                return;
            }
            this.sendFrame(ws, { type: 'ping', ts: Date.now() });
        }, this.heartbeatIntervalMs);
        this.heartbeatTimer.unref?.();
    }

    private handleDisconnect(ws: GatewayWebSocketLike, code: number, reason: string): void {
        if (this.socket !== ws) {
            return;
        }
        this.socket = undefined;
        this.running = false;
        this.clearHeartbeat();
        this.rejectAllPendingRpcs(
            new NotificationError(
                `Gateway connection closed (${code}${reason ? `: ${reason}` : ''})`,
            ),
        );

        if (this.stopping || this.terminalAuthError) {
            return;
        }
        this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        if (this.stopping || this.terminalAuthError || this.reconnectTimer !== undefined) {
            return;
        }
        this.reconnectAttempts += 1;
        const delayMs = Math.min(
            this.maxReconnectDelayMs,
            this.reconnectDelayMs * 2 ** Math.min(this.reconnectAttempts - 1, 6),
        );
        log.warn(`Scheduling gateway reconnect attempt ${this.reconnectAttempts} in ${delayMs}ms`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (this.stopping || this.terminalAuthError) {
                return;
            }
            void this.connectAndAuthenticate().catch((err: unknown) => {
                log.warn(
                    `Gateway reconnect attempt ${this.reconnectAttempts} failed: ${err instanceof Error ? err.message : String(err)}`,
                );
                if (!this.stopping && !this.terminalAuthError) {
                    this.scheduleReconnect();
                }
            });
        }, delayMs);
        this.reconnectTimer.unref?.();
    }

    private async handleGatewayFrame(frame: ReturnType<typeof parseGatewayToClientFrame>): Promise<void> {
        if (!frame) {
            return;
        }
        switch (frame.type) {
            case 'pong':
                return;
            case 'kick':
                log.warn(`Kicked by gateway: ${frame.reason}`);
                this.terminalAuthError = true;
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
                    pending.resolve(frame.result);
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

                const ws = this.socket;
                if (ws && ws.readyState === WebSocket.OPEN) {
                    this.sendFrame(ws, {
                        type: 'event.card_action_result',
                        callbackId: frame.callbackId,
                        ...(firstResponse !== undefined && { response: firstResponse }),
                        ...(firstResponse === undefined && handlerError !== undefined && {
                            error: handlerError,
                        }),
                    });
                }
                return;
            }
        }
    }

    private sendRpc(
        frame: Extract<
            ClientToGatewayFrame,
            { type: 'rpc.send_card' | 'rpc.reply_card' | 'rpc.patch_card' }
        >,
    ): Promise<SendMessageResult | undefined> {
        const ws = this.socket;
        if (!ws || ws.readyState !== WebSocket.OPEN || !this.running) {
            return Promise.reject(
                new NotificationError('Gateway WebSocket client is not connected'),
            );
        }

        return new Promise<SendMessageResult | undefined>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRpcs.delete(frame.rpcId);
                reject(new NotificationError(`Gateway RPC ${frame.type} timed out after ${this.rpcTimeoutMs}ms`));
            }, this.rpcTimeoutMs);
            timer.unref?.();

            this.pendingRpcs.set(frame.rpcId, { resolve, reject, timer });
            try {
                this.sendFrame(ws, frame);
            } catch (err) {
                this.pendingRpcs.delete(frame.rpcId);
                clearTimeout(timer);
                reject(NotificationError.fromLarkError(err));
            }
        });
    }

    private sendFrame(ws: GatewayWebSocketLike, frame: ClientToGatewayFrame): void {
        ws.send(JSON.stringify(frame));
    }

    private clearHeartbeat(): void {
        if (this.heartbeatTimer !== undefined) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
    }

    private clearTimers(): void {
        this.clearHeartbeat();
        if (this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    private rejectAllPendingRpcs(err: Error): void {
        for (const [rpcId, entry] of this.pendingRpcs) {
            clearTimeout(entry.timer);
            entry.reject(err);
            this.pendingRpcs.delete(rpcId);
        }
    }
}
