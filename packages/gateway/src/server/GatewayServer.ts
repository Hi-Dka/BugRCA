import http from 'node:http';
import { type WSConnectionStatus } from '@larksuiteoapi/node-sdk';
import { WebSocketServer } from 'ws';
import {
    type BotAddedHandler,
    type CardActionHandler,
    type FeishuBotInfo,
    type MessageHandler,
} from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { NotificationClient } from '../sdk';
import { type ResolvedGatewayConfig } from '../config';
import { GatewayControl, type GatewayRuntimeStats } from '../control';
import { GatewayStore, normalizeGatewayEmail } from '../store';
import { CardRpcProxy, type RpcFeishuClient } from './CardRpcProxy';
import { WsSessionHub } from './WsSessionHub';

const log = logger.tag('GatewayServer');

/**
 * Defines the Feishu client interface used by `GatewayServer`, extending `RpcFeishuClient` with event subscriptions, lifecycle controls, and optional bot info and connection status queries.
 */
export interface GatewayFeishuClient extends RpcFeishuClient {
    onMessage(handler: MessageHandler): () => void;
    onCardAction(handler: CardActionHandler): () => void;
    onBotAdded(handler: BotAddedHandler): () => void;
    resolveBotInfo?(options?: { forceRefresh?: boolean | undefined }): Promise<FeishuBotInfo>;
    start(): Promise<void>;
    stop(): Promise<void>;
    getConnectionStatus?(): WSConnectionStatus | string;
}

/**
 * Configures a `GatewayServer` instance with resolved gateway config and optional injected Feishu client and store dependencies.
 */
export interface GatewayServerOptions {
    config: ResolvedGatewayConfig;
    feishuClient?: GatewayFeishuClient | undefined;
    store?: GatewayStore | undefined;
}

/**
 * Central Feishu Proxy Gateway server holding Feishu credentials, maintaining a single
 * Feishu long-connection client, and orchestrating `GatewayControl`, `WsSessionHub`,
 * and `CardRpcProxy`.
 */
export class GatewayServer {
    readonly store: GatewayStore;
    readonly control: GatewayControl;
    readonly feishuClient: GatewayFeishuClient;

    private readonly ownsStore: boolean;
    private readonly config: ResolvedGatewayConfig;
    private readonly rpcProxy: CardRpcProxy;
    private readonly sessionHub: WsSessionHub;

    private httpServer: http.Server | undefined;
    private wss: WebSocketServer | undefined;
    private unsubscribers: Array<() => void> = [];
    private resolvedBotOpenId: string | undefined;
    private started = false;

    /**
     * Creates a `GatewayServer` and wires together `GatewayStore`, `GatewayFeishuClient`, `CardRpcProxy`, `WsSessionHub`, and `GatewayControl`.
     * Instantiates default `GatewayStore` and `NotificationClient` instances when not injected via `options`.
     *
     * @param options - Server configuration and optional custom `feishuClient` and `store` instances.
     */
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

        this.rpcProxy = new CardRpcProxy(
            this.feishuClient,
            this.store,
            options.config.server.cardActionTimeoutMs,
        );

        this.sessionHub = new WsSessionHub(
            this.store,
            {
                authTimeoutMs: options.config.server.authTimeoutMs,
                heartbeatTimeoutMs: options.config.server.heartbeatTimeoutMs,
            },
            {
                getBotOpenId: () => this.resolvedBotOpenId,
                onRpcSendCard: (session, frame) =>
                    this.rpcProxy.handleRpcSendCard(this.sessionHub, session, frame),
                onRpcReplyCard: (session, frame) =>
                    this.rpcProxy.handleRpcReplyCard(this.sessionHub, session, frame),
                onRpcPatchCard: (session, frame) =>
                    this.rpcProxy.handleRpcPatchCard(this.sessionHub, session, frame),
                onRpcUploadImage: (session, frame) =>
                    this.rpcProxy.handleRpcUploadImage(this.sessionHub, session, frame),
                onCardActionResult: (session, frame) =>
                    this.rpcProxy.resolveCardActionResult(session, frame),
                onSessionCleanup: (session) => this.rpcProxy.abortCallbacksForSession(session),
            },
        );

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
            forwardGroupMessage: (binding, event) =>
                this.rpcProxy.forwardGroupMessage(this.sessionHub, binding, event),
            forwardGroupCardAction: (binding, event) =>
                this.rpcProxy.forwardGroupCardAction(this.sessionHub, binding, event),
        });
    }

    /**
     * Starts the gateway server: seeds configured users, connects the Feishu client, resolves bot and enterprise user IDs, starts the HTTP/WebSocket server, and launches the heartbeat reaper.
     * Idempotent when the server has already been started.
     */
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
            this.sessionHub.handleConnection(ws);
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

        this.sessionHub.startHeartbeatReaper();
        this.started = true;
        log.info(`GatewayServer listening on ${this.getWsUrl()}`);
    }

    /**
     * Stops the gateway server, unsubscribes Feishu listeners, aborts pending callbacks, closes all WebSocket and HTTP servers, stops the Feishu client, and closes the store if owned.
     * Does nothing when the server is neither started nor listening.
     */
    async stop(): Promise<void> {
        if (!this.started && !this.httpServer) {
            return;
        }
        this.started = false;
        this.sessionHub.stopHeartbeatReaper();

        for (const unsub of this.unsubscribers) {
            try {
                unsub();
            } catch {
                // ignore
            }
        }
        this.unsubscribers = [];

        this.rpcProxy.abortAllForShutdown();
        this.sessionHub.closeAllForShutdown();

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

    /**
     * Returns the TCP port the HTTP/WebSocket server is bound to, falling back to the configured port when not listening.
     *
     * @returns The active or configured listening port number.
     */
    getPort(): number {
        const addr = this.httpServer?.address();
        if (addr && typeof addr === 'object') {
            return addr.port;
        }
        return this.config.server.port;
    }

    /**
     * Builds the local WebSocket endpoint URL for this gateway server, replacing `0.0.0.0` with `127.0.0.1`.
     *
     * @returns The `ws://` URL including host, active port, and configured path.
     */
    getWsUrl(): string {
        const host = this.config.server.host === '0.0.0.0' ? '127.0.0.1' : this.config.server.host;
        return `ws://${host}:${this.getPort()}${this.config.server.path}`;
    }

    /**
     * Returns the Feishu bot `open_id` configured or resolved at startup.
     *
     * @returns The bot `open_id`, or `undefined` if not yet resolved.
     */
    getBotOpenId(): string | undefined {
        return this.resolvedBotOpenId;
    }

    /**
     * Aggregates live gateway runtime statistics from the Feishu client, `WsSessionHub`, and `CardRpcProxy`.
     *
     * @returns A `GatewayRuntimeStats` snapshot of connection state, online users, active routes, rejections, and timeouts.
     */
    getRuntimeStats(): GatewayRuntimeStats {
        const { connections, uniqueEmails } = this.sessionHub.getConnectionSnapshots();
        const wsState = this.feishuClient.getConnectionStatus
            ? this.feishuClient.getConnectionStatus()
            : 'UNKNOWN';

        return {
            wsState,
            onlineConnections: connections.length,
            uniqueOnlineUsers: uniqueEmails.length,
            onlineUserEmails: uniqueEmails,
            activeGroupRoutes: this.sessionHub.getActiveGroupRoutesCount(),
            rejectedCount: this.sessionHub.getRejectedCount(),
            timeoutCount: this.rpcProxy.getTimeoutCount(),
            connections,
        };
    }

    /**
     * Disconnects all active WebSocket client sessions belonging to the specified user email.
     *
     * @param email - Account email whose sessions should be kicked.
     * @param reason - Optional kick reason sent to the clients; defaults to `Kicked by administrator`.
     * @returns The number of client sessions disconnected.
     */
    kickUser(email: string, reason = 'Kicked by administrator'): number {
        return this.sessionHub.kickUser(email, reason);
    }

    /**
     * Removes the active WebSocket routing entry for a Feishu group chat in `WsSessionHub`.
     *
     * @param chatId - Feishu group chat ID to unbind.
     */
    unbindGroupRoute(chatId: string): void {
        this.sessionHub.unbindGroupRoute(chatId);
    }

    /**
     * Inserts configured `seedUsers` into the gateway store if they do not already exist.
     */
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

    /**
     * Resolves configured `adminEmails` and unlinked `seedUsers` to Feishu `open_id`s via the enterprise directory API at startup.
     * Registers resolved admin `open_id`s with `GatewayControl` and binds unlinked user records in the store; logs warnings on lookup failure without aborting startup.
     */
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
                if (
                    existingAdmin &&
                    !existingAdmin.feishuOpenId &&
                    !this.store.getUserByOpenId(openId)
                ) {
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
}
