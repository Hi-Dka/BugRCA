import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { logger } from '@bugrca/shared';
import { type GatewayConnectionSnapshot } from '../control';
import {
    parseClientToGatewayFrame,
    type AuthFrame,
    type CardActionResultFrame,
    type GatewayToClientFrame,
    type RpcPatchCardFrame,
    type RpcReplyCardFrame,
    type RpcSendCardFrame,
    type RpcUploadImageFrame,
} from '@bugrca/shared';
import { type GatewayStore, normalizeGatewayEmail } from '../store';

const log = logger.tag('GatewayServer');

/**
 * Represents a WebSocket client that has passed gateway authentication.
 * Tracks the client identity, the Feishu group chats it claims, heartbeat timing and pending card callbacks.
 */
export interface AuthenticatedClientSession {
    clientId: string;
    email: string;
    ws: WebSocket;
    claimedChatIds: Set<string>;
    connectedAt: string;
    lastHeartbeatAtMs: number;
    pendingCallbacks: Set<string>;
}

/**
 * Describes the callbacks `WsSessionHub` uses to delegate bot information, RPC frame handling and session cleanup to its owner.
 */
export interface WsSessionHubCallbacks {
    getBotOpenId: () => string | undefined;
    onRpcSendCard: (session: AuthenticatedClientSession, frame: RpcSendCardFrame) => Promise<void>;
    onRpcReplyCard: (session: AuthenticatedClientSession, frame: RpcReplyCardFrame) => Promise<void>;
    onRpcPatchCard: (session: AuthenticatedClientSession, frame: RpcPatchCardFrame) => Promise<void>;
    onRpcUploadImage: (session: AuthenticatedClientSession, frame: RpcUploadImageFrame) => Promise<void>;
    onCardActionResult: (session: AuthenticatedClientSession, frame: CardActionResultFrame) => void;
    onSessionCleanup: (session: AuthenticatedClientSession) => void;
}

/**
 * Manages authenticated BugRCA WebSocket client sessions, per-chat route exclusivity,
 * heartbeat eviction, and administrative kick/unbind operations.
 */
export class WsSessionHub {
    private readonly routeByChatId = new Map<string, AuthenticatedClientSession>();
    private readonly clientsById = new Map<string, AuthenticatedClientSession>();
    private heartbeatReaper: ReturnType<typeof setInterval> | undefined;
    private rejectedCount = 0;

    /**
     * Creates a session hub bound to the gateway store and the owner-supplied callbacks.
     *
     * @param store - Gateway store used to authenticate users and look up group bindings.
     * @param options - Timeouts: `authTimeoutMs` for the first auth frame and `heartbeatTimeoutMs` for client heartbeats.
     * @param callbacks - Callbacks invoked for RPC frames, card action results and session cleanup.
     */
    constructor(
        private readonly store: GatewayStore,
        private readonly options: { authTimeoutMs: number; heartbeatTimeoutMs: number },
        private readonly callbacks: WsSessionHubCallbacks,
    ) {}

    /**
     * Starts the periodic timer that evicts sessions whose heartbeat has timed out.
     * Does nothing when the reaper is already running; the check interval is one third of the heartbeat timeout, clamped to 100ms-10s, and the timer is unref'd.
     */
    startHeartbeatReaper(): void {
        if (this.heartbeatReaper) {
            return;
        }
        const checkIntervalMs = Math.min(
            10_000,
            Math.max(100, Math.floor(this.options.heartbeatTimeoutMs / 3)),
        );
        this.heartbeatReaper = setInterval(() => {
            this.reapStaleSessions();
        }, checkIntervalMs);
        this.heartbeatReaper.unref?.();
    }

    /**
     * Stops the heartbeat reaper timer if it is running.
     */
    stopHeartbeatReaper(): void {
        if (this.heartbeatReaper) {
            clearInterval(this.heartbeatReaper);
            this.heartbeatReaper = undefined;
        }
    }

    /**
     * Returns the authenticated session currently routed to a group chat.
     * Sessions whose WebSocket is no longer open are treated as absent.
     *
     * @param chatId - Feishu group chat ID to look up.
     * @returns The session serving the chat, or `undefined` when none is routed or its socket is not open.
     */
    getSessionForChat(chatId: string): AuthenticatedClientSession | undefined {
        const session = this.routeByChatId.get(chatId);
        return session && session.ws.readyState === WebSocket.OPEN ? session : undefined;
    }

    /**
     * Returns the number of connections rejected during authentication since startup.
     *
     * @returns The cumulative count of rejected authentication attempts.
     */
    getRejectedCount(): number {
        return this.rejectedCount;
    }

    /**
     * Returns the number of group chats that currently have a client route.
     *
     * @returns The number of entries in the chat-to-session routing table.
     */
    getActiveGroupRoutesCount(): number {
        return this.routeByChatId.size;
    }

    /**
     * Builds serializable snapshots of all connected client sessions.
     * Also collects the distinct account emails of the connected clients, sorted alphabetically.
     *
     * @returns An object with the per-connection `connections` snapshots and the sorted `uniqueEmails` list.
     */
    getConnectionSnapshots(): {
        connections: GatewayConnectionSnapshot[];
        uniqueEmails: string[];
    } {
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
        return { connections, uniqueEmails: Array.from(uniqueEmails).sort() };
    }

    /**
     * Serializes a gateway frame as JSON and sends it over the WebSocket.
     * Silently skips sending when the socket is not open.
     *
     * @param ws - Target WebSocket connection.
     * @param frame - Gateway-to-client frame to send.
     */
    sendFrame(ws: WebSocket, frame: GatewayToClientFrame): void {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(frame));
        }
    }

    /**
     * Disconnects every session that belongs to the given account.
     * Sends each client a `kick` frame with the reason and closes its socket with code 4008.
     *
     * @param email - Account email whose sessions are disconnected; normalized before matching.
     * @param reason - Optional kick reason sent to the clients; defaults to `Kicked by administrator`.
     * @returns The number of sessions that were disconnected.
     */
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

    /**
     * Removes the route of a group chat after an administrator unbinds it.
     * The owning session is disconnected with a `kick` frame only when it has no other claimed chats left.
     *
     * @param chatId - Feishu group chat ID to unbind; surrounding whitespace is trimmed.
     */
    unbindGroupRoute(chatId: string): void {
        const normalized = chatId.trim();
        const session = this.routeByChatId.get(normalized);
        if (!session) {
            return;
        }
        this.routeByChatId.delete(normalized);
        session.claimedChatIds.delete(normalized);
        if (session.claimedChatIds.size === 0) {
            this.disconnectSession(
                session,
                4008,
                `Group ${normalized} unbound by administrator`,
                true,
            );
        }
    }

    /**
     * Notifies and closes all connected clients during gateway shutdown.
     * Sends each client a `kick` frame, closes its socket with code 1001 (errors are ignored) and clears the routing and client tables.
     */
    closeAllForShutdown(): void {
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
    }

    /**
     * Handles a newly accepted WebSocket connection through its whole lifecycle.
     * Requires a valid `auth` frame before the auth timeout, rejecting malformed or out-of-order frames; after authentication it answers pings and dispatches RPC and card action result frames to the callbacks, and cleans up the session on close or error.
     *
     * @param ws - Newly accepted WebSocket connection.
     */
    handleConnection(ws: WebSocket): void {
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
        }, this.options.authTimeoutMs);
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
                session = this.authenticateSession(ws, frame);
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
                    void this.callbacks.onRpcSendCard(session, frame);
                    break;
                case 'rpc.reply_card':
                    void this.callbacks.onRpcReplyCard(session, frame);
                    break;
                case 'rpc.patch_card':
                    void this.callbacks.onRpcPatchCard(session, frame);
                    break;
                case 'rpc.upload_image':
                    void this.callbacks.onRpcUploadImage(session, frame);
                    break;
                case 'event.card_action_result':
                    this.callbacks.onCardActionResult(session, frame);
                    break;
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

    /**
     * Validates an `auth` frame and registers the resulting session.
     * Rejects (sending `auth_error` and closing the socket) when no chat IDs are claimed, the credentials are invalid, the account does not own a claimed group, or a claimed group is already served by an open client; otherwise registers the routes and replies with `auth_ok`.
     *
     * @param ws - WebSocket connection that sent the frame.
     * @param frame - Authentication frame containing credentials, claimed chat IDs and optional client ID.
     * @returns The newly registered session, or `undefined` when authentication was rejected.
     */
    private authenticateSession(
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
        const session: AuthenticatedClientSession = {
            clientId,
            email: user.email,
            ws,
            claimedChatIds: new Set(claimedChatIds),
            connectedAt: new Date().toISOString(),
            lastHeartbeatAtMs: Date.now(),
            pendingCallbacks: new Set(),
        };

        this.clientsById.set(clientId, session);
        for (const chatId of claimedChatIds) {
            this.routeByChatId.set(chatId, session);
        }

        const botOpenId = this.callbacks.getBotOpenId();
        const authOk: Extract<GatewayToClientFrame, { type: 'auth_ok' }> = {
            type: 'auth_ok',
            clientId,
            email: user.email,
            boundChatIds: claimedChatIds,
        };
        if (botOpenId !== undefined) authOk.botOpenId = botOpenId;
        this.sendFrame(ws, authOk);

        log.info(
            `Authenticated client ${clientId} (${user.email}) claiming groups [${claimedChatIds.join(', ')}]`,
        );
        return session;
    }

    /**
     * Disconnects every session whose last heartbeat is older than the heartbeat timeout.
     * Evicted sessions are closed with code 4002 without a `kick` frame.
     */
    private reapStaleSessions(): void {
        const nowMs = Date.now();
        for (const session of Array.from(this.clientsById.values())) {
            if (nowMs - session.lastHeartbeatAtMs > this.options.heartbeatTimeoutMs) {
                log.warn(
                    `Evicting client ${session.clientId} (${session.email}) after heartbeat timeout`,
                );
                this.disconnectSession(session, 4002, 'Heartbeat timeout', false);
            }
        }
    }

    /**
     * Cleans up a session and closes its WebSocket.
     * Optionally sends a `kick` frame first; errors raised while sending or closing are ignored.
     *
     * @param session - Session to disconnect.
     * @param code - WebSocket close code.
     * @param reason - Close reason, also used as the kick reason.
     * @param sendKick - Whether to send a `kick` frame before closing.
     */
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

    /**
     * Removes a session from the client and route tables and notifies the owner.
     * Only removes entries that still point to this exact session, then invokes `onSessionCleanup`.
     *
     * @param session - Session to remove.
     */
    private cleanupSession(session: AuthenticatedClientSession): void {
        if (this.clientsById.get(session.clientId) === session) {
            this.clientsById.delete(session.clientId);
        }
        for (const chatId of session.claimedChatIds) {
            if (this.routeByChatId.get(chatId) === session) {
                this.routeByChatId.delete(chatId);
            }
        }
        this.callbacks.onSessionCleanup(session);
    }
}
