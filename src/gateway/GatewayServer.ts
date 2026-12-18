import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { type WSConnectionStatus } from '@larksuiteoapi/node-sdk';
import { WebSocket, WebSocketServer } from 'ws';
import {
    type BotAddedHandler,
    type CardActionEvent,
    type CardActionHandler,
    type FeishuBotInfo,
    type MessageEvent,
    type MessageHandler,
    NotificationClient,
} from '../notification';
import { logger } from '../utils/logger';
import {
    GatewayControl,
    type GatewayFeishuAdapter,
    type GatewayRuntimeStats,
} from './GatewayControl';
import { GatewayStore, type GroupBindingRecord, normalizeGatewayEmail } from './GatewayStore';
import { type ResolvedGatewayConfig } from './config';
import {
    type AuthFrame,
    type GatewayToClientFrame,
    type RpcPatchCardFrame,
    type RpcReplyCardFrame,
    type RpcSendCardFrame,
    parseClientToGatewayFrame,
} from './protocol';

const log = logger.tag('GatewayServer');

const MAX_TRACKED_INBOUND_MESSAGE_IDS = 10_000;

export interface GatewayFeishuClient extends GatewayFeishuAdapter {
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
    onMessage(handler: MessageHandler): () => void;
    onCardAction(handler: CardActionHandler): () => void;
    onBotAdded(handler: BotAddedHandler): () => void;
    resolveBotInfo?(options?: { forceRefresh?: boolean | undefined }): Promise<FeishuBotInfo>;
    start(): Promise<void>;
    stop(): Promise<void>;
    getConnectionStatus?(): WSConnectionStatus | string;
}

export interface GatewayServerOptions {
    config: ResolvedGatewayConfig;
    feishuClient?: GatewayFeishuClient | undefined;
    store?: GatewayStore | undefined;
}

interface AuthenticatedClientSession {
    clientId: string;
    email: string;
    ws: WebSocket;
    claimedChatIds: Set<string>;
    connectedAt: string;
    lastHeartbeatAtMs: number;
    pendingCallbacks: Set<string>;
}

interface PendingCardCallback {
    callbackId: string;
    session: AuthenticatedClientSession;
    timer: ReturnType<typeof setTimeout>;
    resolve: (response: Record<string, unknown> | undefined) => void;
}

/**
 * Central Feishu Proxy Gateway server holding Feishu credentials, maintaining a single
 * Feishu long-connection client, authenticating local BugRCA WebSocket clients, and
 * enforcing strict group routing and control-plane policies.
 */
export class GatewayServer {
    readonly store: GatewayStore;
    readonly control: GatewayControl;
    readonly feishuClient: GatewayFeishuClient;

    private readonly ownsStore: boolean;
    private readonly config: ResolvedGatewayConfig;
    private readonly routeByChatId = new Map<string, AuthenticatedClientSession>();
    private readonly clientsById = new Map<string, AuthenticatedClientSession>();
    private readonly pendingCallbacks = new Map<string, PendingCardCallback>();
    private readonly inboundChatByMessageId = new Map<string, string>();

    private httpServer: http.Server | undefined;
    private wss: WebSocketServer | undefined;
    private heartbeatReaper: ReturnType<typeof setInterval> | undefined;
    private unsubscribers: Array<() => void> = [];
    private resolvedBotOpenId: string | undefined;
    private rejectedCount = 0;
    private timeoutCount = 0;
    private started = false;

    constructor(options: GatewayServerOptions) {
        this.config = options.config;
        this.resolvedBotOpenId = options.config.feishu.botOpenId;
        this.ownsStore = options.store === undefined;
        this.store = options.store ?? new GatewayStore(options.config.storage);
        this.feishuClient =
            options.feishuClient ??
            new NotificationClient({
                appId: options.config.feishu.appId,
                appSecret: options.config.feishu.appSecret,
                ...(options.config.feishu.domain !== undefined && {
                    domain: options.config.feishu.domain,
                }),
            });

        this.control = new GatewayControl({
            feishu: this.feishuClient,
            store: this.store,
            adminEmails: options.config.feishu.adminEmails,
            adminOpenIds: options.config.feishu.adminOpenIds,
            adminUserIds: options.config.feishu.adminUserIds,
            allowedEmailDomains: options.config.feishu.allowedEmailDomains,
            allowedTenantKey: options.config.feishu.allowedTenantKey,
            publicGatewayUrl: options.config.server.publicUrl,
            claimTtlMs: options.config.server.claimTtlMs,
            getBotOpenId: () => this.resolvedBotOpenId,
            getRuntimeStats: () => this.getRuntimeStats(),
            onKickUser: (email, reason) => this.kickUser(email, reason),
            onUnbindGroup: (chatId) => this.unbindGroupRoute(chatId),
            forwardGroupMessage: (binding, event) => this.forwardGroupMessage(binding, event),
            forwardGroupCardAction: (binding, event) => this.forwardGroupCardAction(binding, event),
        });
    }

    async start(): Promise<void> {
        if (this.started) {
            return;
        }

        this.seedConfiguredUsers();
        this.unsubscribers = [
            this.feishuClient.onMessage((event) => this.control.handleMessage(event)),
            this.feishuClient.onCardAction((event) => this.control.handleCardAction(event)),
            this.feishuClient.onBotAdded((event) => this.control.handleBotAdded(event)),
        ];

        await this.feishuClient.start();
        if (!this.resolvedBotOpenId && this.feishuClient.resolveBotInfo) {
            try {
                const info = await this.feishuClient.resolveBotInfo();
                if (info.openId) {
                    this.resolvedBotOpenId = info.openId;
                    log.info(`Resolved gateway Feishu bot open_id=${info.openId}`);
                }
            } catch (err) {
                log.warn(`Failed resolving bot open_id at startup: ${String(err)}`);
            }
        }
        await this.resolveStartupEnterpriseUsers();

        const wss = new WebSocketServer({ noServer: true });
        this.wss = wss;
        wss.on('connection', (ws) => {
            this.handleWsConnection(ws);
        });

        const server = http.createServer((req, res) => {
            if (req.url === '/healthz') {
                const stats = this.getRuntimeStats();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        ok: true,
                        wsState: stats.wsState,
                        onlineConnections: stats.onlineConnections,
                        uniqueOnlineUsers: stats.uniqueOnlineUsers,
                        activeGroupRoutes: stats.activeGroupRoutes,
                    }),
                );
                return;
            }
            res.writeHead(404);
            res.end('Not found');
        });
        this.httpServer = server;

        server.on('upgrade', (req, socket, head) => {
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (url.pathname !== this.config.server.path) {
                socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
                socket.destroy();
                return;
            }
            wss.handleUpgrade(req, socket, head, (ws) => {
                wss.emit('connection', ws, req);
            });
        });

        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.config.server.port, this.config.server.host, () => {
                server.off('error', reject);
                resolve();
            });
        });

        const checkIntervalMs = Math.min(
            10_000,
            Math.max(100, Math.floor(this.config.server.heartbeatTimeoutMs / 3)),
        );
        this.heartbeatReaper = setInterval(() => {
            this.reapStaleSessions();
        }, checkIntervalMs);
        this.heartbeatReaper.unref?.();

        this.started = true;
        log.info(`GatewayServer listening on ${this.getWsUrl()}`);
    }

    async stop(): Promise<void> {
        if (!this.started && !this.httpServer) {
            return;
        }
        this.started = false;

        if (this.heartbeatReaper) {
            clearInterval(this.heartbeatReaper);
            this.heartbeatReaper = undefined;
        }

        for (const unsub of this.unsubscribers) {
            try {
                unsub();
            } catch {
                // ignore
            }
        }
        this.unsubscribers = [];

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

        for (const session of Array.from(this.clientsById.values())) {
            try {
                this.sendFrame(session.ws, {
                    type: 'kick',
                    reason: 'Gateway server shutting down',
                });
                session.ws.close(1001, 'Server shutting down');
            } catch {
                // ignore
            }
        }
        this.routeByChatId.clear();
        this.clientsById.clear();

        if (this.wss) {
            for (const client of this.wss.clients) {
                try {
                    client.terminate();
                } catch {
                    // ignore
                }
            }
            await new Promise<void>((resolve) => {
                this.wss!.close(() => resolve());
            });
            this.wss = undefined;
        }

        if (this.httpServer) {
            await new Promise<void>((resolve) => {
                this.httpServer!.close(() => resolve());
            });
            this.httpServer = undefined;
        }

        await this.feishuClient.stop();

        if (this.ownsStore) {
            this.store.close();
        }
        log.info('GatewayServer stopped');
    }

    getPort(): number {
        const addr = this.httpServer?.address();
        if (addr && typeof addr === 'object') {
            return addr.port;
        }
        return this.config.server.port;
    }

    getWsUrl(): string {
        const host = this.config.server.host === '0.0.0.0' ? '127.0.0.1' : this.config.server.host;
        return `ws://${host}:${this.getPort()}${this.config.server.path}`;
    }

    getBotOpenId(): string | undefined {
        return this.resolvedBotOpenId;
    }

    getRuntimeStats(): GatewayRuntimeStats {
        const uniqueEmails = new Set<string>();
        const connections = Array.from(this.clientsById.values()).map((session) => {
            uniqueEmails.add(session.email);
            return {
                clientId: session.clientId,
                email: session.email,
                claimedChatIds: Array.from(session.claimedChatIds),
                connectedAt: session.connectedAt,
                lastHeartbeatAt: new Date(session.lastHeartbeatAtMs).toISOString(),
            };
        });

        const wsState = this.feishuClient.getConnectionStatus
            ? this.feishuClient.getConnectionStatus()
            : 'UNKNOWN';

        return {
            wsState,
            onlineConnections: connections.length,
            uniqueOnlineUsers: uniqueEmails.size,
            onlineUserEmails: Array.from(uniqueEmails).sort(),
            activeGroupRoutes: this.routeByChatId.size,
            rejectedCount: this.rejectedCount,
            timeoutCount: this.timeoutCount,
            connections,
        };
    }

    kickUser(email: string, reason = 'Kicked by administrator'): number {
        const targetEmail = normalizeGatewayEmail(email);
        let disconnected = 0;
        for (const session of Array.from(this.clientsById.values())) {
            if (session.email === targetEmail) {
                disconnected += 1;
                this.disconnectSession(session, 4008, reason, true);
            }
        }
        return disconnected;
    }

    unbindGroupRoute(chatId: string): void {
        const normalized = chatId.trim();
        const session = this.routeByChatId.get(normalized);
        if (!session) {
            return;
        }
        this.routeByChatId.delete(normalized);
        session.claimedChatIds.delete(normalized);
        if (session.claimedChatIds.size === 0) {
            this.disconnectSession(session, 4008, `Group ${normalized} unbound by administrator`, true);
        }
    }

    private seedConfiguredUsers(): void {
        for (const seed of this.config.seedUsers) {
            if (this.store.getUserByEmail(seed.email)) {
                continue;
            }
            this.store.createUser({
                email: seed.email,
                password: seed.password,
                feishuOpenId: seed.feishuOpenId,
                feishuUserId: seed.feishuUserId,
                role: seed.role ?? 'user',
            });
            log.info(`Seeded gateway user ${seed.email} (role=${seed.role ?? 'user'})`);
        }
    }

    private async resolveStartupEnterpriseUsers(): Promise<void> {
        if (!this.feishuClient.lookupUserIdsByEmails) {
            return;
        }
        const adminEmailSet = new Set(this.config.feishu.adminEmails);
        const unlinkedSeeds = this.config.seedUsers.filter((seed) => {
            const existing = this.store.getUserByEmail(seed.email);
            return existing !== undefined && existing.feishuOpenId === undefined;
        });

        const emailsToLookup = Array.from(
            new Set([
                ...this.config.feishu.adminEmails,
                ...unlinkedSeeds.map((seed) => seed.email),
            ]),
        );
        if (emailsToLookup.length === 0) {
            return;
        }

        try {
            const results = await this.feishuClient.lookupUserIdsByEmails(emailsToLookup);
            const resolvedMap = new Map<string, string>();
            for (const entry of results) {
                const openId = entry.openId?.trim();
                if (openId) {
                    resolvedMap.set(normalizeGatewayEmail(entry.email), openId);
                }
            }

            for (const adminEmail of adminEmailSet) {
                const openId = resolvedMap.get(adminEmail);
                if (!openId) {
                    log.warn(
                        `Could not resolve configured feishu.adminEmails entry "${adminEmail}" to an internal Feishu open_id; verify email, contact:user.id:readonly permission, and app availability scope`,
                    );
                    continue;
                }
                this.control.addResolvedAdminOpenId(openId);
                const existingAdmin = this.store.getUserByEmail(adminEmail);
                if (existingAdmin && !existingAdmin.feishuOpenId && !this.store.getUserByOpenId(openId)) {
                    this.store.bindUserFeishuOpenId(adminEmail, openId);
                }
                log.info(`Resolved super-admin email ${adminEmail} -> open_id=${openId}`);
            }

            for (const seed of unlinkedSeeds) {
                const openId = resolvedMap.get(seed.email);
                if (openId && !this.store.getUserByOpenId(openId)) {
                    this.store.bindUserFeishuOpenId(seed.email, openId);
                }
            }
        } catch (err) {
            log.warn(`Startup enterprise directory lookup failed: ${String(err)}`);
        }
    }

    private handleWsConnection(ws: WebSocket): void {
        let session: AuthenticatedClientSession | undefined;

        const authTimer = setTimeout(() => {
            if (!session) {
                this.rejectedCount += 1;
                this.sendFrame(ws, {
                    type: 'auth_error',
                    code: 'INVALID_AUTH',
                    message: 'Authentication timed out',
                });
                ws.close(4001, 'Authentication timeout');
            }
        }, this.config.server.authTimeoutMs);
        authTimer.unref?.();

        ws.on('message', (data) => {
            const rawText = typeof data === 'string' ? data : data.toString('utf8');
            const frame = parseClientToGatewayFrame(rawText);
            if (!frame) {
                if (!session) {
                    clearTimeout(authTimer);
                    this.rejectedCount += 1;
                    this.sendFrame(ws, {
                        type: 'auth_error',
                        code: 'INVALID_AUTH',
                        message: 'Malformed frame before authentication',
                    });
                    ws.close(4001, 'Invalid auth frame');
                }
                return;
            }

            if (!session) {
                if (frame.type !== 'auth') {
                    clearTimeout(authTimer);
                    this.rejectedCount += 1;
                    this.sendFrame(ws, {
                        type: 'auth_error',
                        code: 'INVALID_AUTH',
                        message: 'Expected auth frame first',
                    });
                    ws.close(4001, 'Auth required');
                    return;
                }
                clearTimeout(authTimer);
                session = this.authenticateWsSession(ws, frame);
                return;
            }

            switch (frame.type) {
                case 'auth':
                    break;
                case 'ping':
                    session.lastHeartbeatAtMs = Date.now();
                    this.sendFrame(ws, { type: 'pong', ts: frame.ts });
                    break;
                case 'rpc.send_card':
                    void this.handleRpcSendCard(session, frame);
                    break;
                case 'rpc.reply_card':
                    void this.handleRpcReplyCard(session, frame);
                    break;
                case 'rpc.patch_card':
                    void this.handleRpcPatchCard(session, frame);
                    break;
                case 'event.card_action_result': {
                    const pending = this.pendingCallbacks.get(frame.callbackId);
                    if (pending && pending.session === session) {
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
                    break;
                }
            }
        });

        ws.on('close', () => {
            clearTimeout(authTimer);
            if (session) {
                this.cleanupSession(session);
            }
        });

        ws.on('error', (err) => {
            clearTimeout(authTimer);
            log.debug(`WS client error: ${String(err)}`);
            if (session) {
                this.cleanupSession(session);
            }
        });
    }

    private authenticateWsSession(
        ws: WebSocket,
        frame: AuthFrame,
    ): AuthenticatedClientSession | undefined {
        const claimedChatIds = Array.from(
            new Set(frame.claimedChatIds.map((id) => id.trim()).filter((id) => id.length > 0)),
        );
        if (claimedChatIds.length === 0) {
            this.rejectedCount += 1;
            this.sendFrame(ws, {
                type: 'auth_error',
                code: 'INVALID_AUTH',
                message: 'claimedChatIds must contain at least one Feishu group chat_id',
            });
            ws.close(4001, 'Missing claimedChatIds');
            return undefined;
        }

        const user = this.store.authenticateUser(frame.email, frame.password);
        if (!user) {
            this.rejectedCount += 1;
            this.sendFrame(ws, {
                type: 'auth_error',
                code: 'UNAUTHORIZED',
                message: 'Invalid gateway email/password or account disabled',
            });
            ws.close(4001, 'Unauthorized');
            return undefined;
        }

        for (const chatId of claimedChatIds) {
            const binding = this.store.getGroupBinding(chatId);
            if (!binding || binding.email !== user.email) {
                this.rejectedCount += 1;
                this.sendFrame(ws, {
                    type: 'auth_error',
                    code: 'FORBIDDEN',
                    message: `Account ${user.email} is not bound as owner of group ${chatId}`,
                });
                ws.close(4003, 'Group ownership forbidden');
                return undefined;
            }
            const conflict = this.routeByChatId.get(chatId);
            if (conflict && conflict.ws.readyState === WebSocket.OPEN) {
                this.rejectedCount += 1;
                this.sendFrame(ws, {
                    type: 'auth_error',
                    code: 'ROUTE_CONFLICT',
                    message: `Group ${chatId} is already served by online client ${conflict.clientId}`,
                });
                ws.close(4009, 'Route conflict');
                return undefined;
            }
        }

        const requestedClientId = frame.clientId?.trim();
        const clientId =
            requestedClientId && !this.clientsById.has(requestedClientId)
                ? requestedClientId
                : randomUUID();
        const nowIso = new Date().toISOString();
        const session: AuthenticatedClientSession = {
            clientId,
            email: user.email,
            ws,
            claimedChatIds: new Set(claimedChatIds),
            connectedAt: nowIso,
            lastHeartbeatAtMs: Date.now(),
            pendingCallbacks: new Set(),
        };

        this.clientsById.set(clientId, session);
        for (const chatId of claimedChatIds) {
            this.routeByChatId.set(chatId, session);
        }

        this.sendFrame(ws, {
            type: 'auth_ok',
            clientId,
            email: user.email,
            ...(this.resolvedBotOpenId !== undefined && { botOpenId: this.resolvedBotOpenId }),
            boundChatIds: claimedChatIds,
        });
        log.info(
            `Authenticated client ${clientId} (${user.email}) claiming groups [${claimedChatIds.join(', ')}]`,
        );
        return session;
    }

    private reapStaleSessions(): void {
        const nowMs = Date.now();
        for (const session of Array.from(this.clientsById.values())) {
            if (nowMs - session.lastHeartbeatAtMs > this.config.server.heartbeatTimeoutMs) {
                log.warn(
                    `Evicting client ${session.clientId} (${session.email}) after heartbeat timeout`,
                );
                this.disconnectSession(session, 4002, 'Heartbeat timeout', false);
            }
        }
    }

    private disconnectSession(
        session: AuthenticatedClientSession,
        code: number,
        reason: string,
        sendKick: boolean,
    ): void {
        if (sendKick && session.ws.readyState === WebSocket.OPEN) {
            try {
                this.sendFrame(session.ws, { type: 'kick', reason });
            } catch {
                // ignore
            }
        }
        this.cleanupSession(session);
        try {
            if (
                session.ws.readyState === WebSocket.OPEN ||
                session.ws.readyState === WebSocket.CONNECTING
            ) {
                session.ws.close(code, reason);
            }
        } catch {
            // ignore
        }
    }

    private cleanupSession(session: AuthenticatedClientSession): void {
        if (this.clientsById.get(session.clientId) === session) {
            this.clientsById.delete(session.clientId);
        }
        for (const chatId of session.claimedChatIds) {
            if (this.routeByChatId.get(chatId) === session) {
                this.routeByChatId.delete(chatId);
            }
        }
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

    private trackInboundMessageChat(messageId: string, chatId: string): void {
        this.inboundChatByMessageId.set(messageId, chatId);
        if (this.inboundChatByMessageId.size > MAX_TRACKED_INBOUND_MESSAGE_IDS) {
            const oldestKey = this.inboundChatByMessageId.keys().next().value;
            if (oldestKey !== undefined) {
                this.inboundChatByMessageId.delete(oldestKey);
            }
        }
    }

    private forwardGroupMessage(
        binding: GroupBindingRecord,
        event: MessageEvent,
    ): { delivered: boolean; reason?: 'offline' | undefined } {
        const session = this.routeByChatId.get(binding.chatId);
        if (!session || session.ws.readyState !== WebSocket.OPEN) {
            return { delivered: false, reason: 'offline' };
        }
        this.trackInboundMessageChat(event.messageId, binding.chatId);
        this.sendFrame(session.ws, {
            type: 'event.message',
            event,
        });
        return { delivered: true };
    }

    private forwardGroupCardAction(
        binding: GroupBindingRecord,
        event: CardActionEvent,
    ): Promise<Record<string, unknown> | undefined> {
        const session = this.routeByChatId.get(binding.chatId);
        if (!session || session.ws.readyState !== WebSocket.OPEN) {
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
            }, this.config.server.cardActionTimeoutMs);
            timer.unref?.();

            this.pendingCallbacks.set(callbackId, {
                callbackId,
                session,
                timer,
                resolve,
            });
            session.pendingCallbacks.add(callbackId);

            this.sendFrame(session.ws, {
                type: 'event.card_action',
                callbackId,
                event,
            });
        });
    }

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

    private async handleRpcSendCard(
        session: AuthenticatedClientSession,
        frame: RpcSendCardFrame,
    ): Promise<void> {
        if (frame.target?.type !== 'chat_id' || !this.isChatAuthorizedForSession(session, frame.target.id)) {
            this.sendFrame(session.ws, {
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
                    ...(sent.rootId !== undefined && { rootId: sent.rootId }),
                    ...(sent.threadId !== undefined && { threadId: sent.threadId }),
                    email: session.email,
                    clientId: session.clientId,
                    source: 'client',
                });
            }
            this.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: true,
                result: sent,
            });
        } catch (err) {
            this.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 500,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    private async handleRpcReplyCard(
        session: AuthenticatedClientSession,
        frame: RpcReplyCardFrame,
    ): Promise<void> {
        const inboundChatId = this.inboundChatByMessageId.get(frame.messageId);
        const outbound = inboundChatId === undefined
            ? this.store.findOutboundMessage(frame.messageId)
            : undefined;
        const targetChatId =
            inboundChatId ??
            (outbound && outbound.email === session.email ? outbound.chatId : undefined);

        if (!this.isChatAuthorizedForSession(session, targetChatId)) {
            this.sendFrame(session.ws, {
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
                    ...(sent.threadId !== undefined && { threadId: sent.threadId }),
                    email: session.email,
                    clientId: session.clientId,
                    source: 'client',
                });
            }
            this.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: true,
                result: sent,
            });
        } catch (err) {
            this.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 500,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    private async handleRpcPatchCard(
        session: AuthenticatedClientSession,
        frame: RpcPatchCardFrame,
    ): Promise<void> {
        const outbound = this.store.findOutboundMessage(frame.messageId);
        if (
            !outbound ||
            outbound.email !== session.email ||
            !this.isChatAuthorizedForSession(session, outbound.chatId)
        ) {
            this.sendFrame(session.ws, {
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
            this.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: true,
            });
        } catch (err) {
            this.sendFrame(session.ws, {
                type: 'rpc.result',
                rpcId: frame.rpcId,
                ok: false,
                code: 500,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    private sendFrame(ws: WebSocket, frame: GatewayToClientFrame): void {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(frame));
        }
    }
}
