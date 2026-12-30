import WebSocket from 'ws';
import { logger } from '../../utils';
import { NotificationError } from '../errors';
import {
    parseGatewayToClientFrame,
    type AuthOkFrame,
    type ClientToGatewayFrame,
    type GatewayToClientFrame,
} from '../protocol';

const log = logger.tag('GatewaySocketSession');

/**
 * Describes the minimal WebSocket surface required by `GatewaySocketSession`, enabling real `ws` sockets or test doubles.
 */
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

/**
 * Configures a `GatewaySocketSession` with gateway URL, credentials, claimed chats, reconnect and heartbeat timings, and socket factory.
 */
export interface GatewaySocketSessionConfig {
    gatewayUrl: string;
    email: string;
    password: string;
    claimedChatIds: readonly string[];
    clientId: string;
    clientVersion?: string | undefined;
    reconnectDelayMs: number;
    maxReconnectDelayMs: number;
    heartbeatIntervalMs: number;
    heartbeatTimeoutMs: number;
    connectTimeoutMs: number;
    createSocket: (url: string) => GatewayWebSocketLike;
}

/**
 * Defines lifecycle callbacks invoked by `GatewaySocketSession` on authentication success, inbound frames, and disconnects.
 */
export interface GatewaySocketSessionCallbacks {
    onAuthOk: (frame: AuthOkFrame) => void;
    onFrame: (frame: GatewayToClientFrame) => void | Promise<void>;
    onDisconnect: (reason: string) => void;
}

/**
 * Converts a `ws` `RawData` payload into a UTF-8 string.
 *
 * @param data - Raw WebSocket message payload (string, `Buffer`, `Buffer[]`, or `ArrayBuffer`).
 * @returns The decoded UTF-8 string.
 */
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

/**
 * Manages the authenticated WebSocket connection to the Feishu Proxy Gateway,
 * including auth handshake, ping/pong heartbeat monitoring, and exponential-backoff reconnect.
 */
export class GatewaySocketSession {
    private socket: GatewayWebSocketLike | undefined;
    private running = false;
    private stopping = false;
    private terminalAuthError = false;
    private startPromise: Promise<void> | undefined;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private reconnectAttempts = 0;
    private lastInboundAt = 0;

    /**
     * Creates a `GatewaySocketSession` with the given connection configuration and lifecycle callbacks.
     *
     * @param config - Connection, authentication, heartbeat, and reconnect settings.
     * @param callbacks - Handlers for `auth_ok`, inbound gateway frames, and disconnect notifications.
     */
    constructor(
        private readonly config: GatewaySocketSessionConfig,
        private readonly callbacks: GatewaySocketSessionCallbacks,
    ) {}

    /**
     * Checks whether the session is authenticated and its underlying WebSocket is open.
     *
     * @returns `true` when running with an open socket; otherwise `false`.
     */
    isConnected(): boolean {
        return this.running && this.socket?.readyState === WebSocket.OPEN;
    }

    /**
     * Marks the session as having encountered a terminal error so automatic reconnection is suppressed.
     */
    markTerminalError(): void {
        this.terminalAuthError = true;
    }

    /**
     * Serializes a client frame as JSON and sends it over the active WebSocket.
     *
     * @param frame - Client-to-gateway frame to transmit.
     * @returns `true` if the socket was open and the frame was sent; `false` otherwise.
     */
    sendFrame(frame: ClientToGatewayFrame): boolean {
        const ws = this.socket;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            return false;
        }
        ws.send(JSON.stringify(frame));
        return true;
    }

    /**
     * Opens the WebSocket connection and completes the gateway authentication handshake.
     * Idempotent when already running and de-duplicated across concurrent callers sharing an in-flight start promise.
     */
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

    /**
     * Stops the session, cancels heartbeat and reconnect timers, and closes the active WebSocket.
     * Falls back to `terminate()` if closing the socket throws.
     */
    async stop(): Promise<void> {
        this.stopping = true;
        this.running = false;
        this.clearTimers();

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

    /**
     * Creates a WebSocket, sends the `auth` frame on open, and resolves once `auth_ok` is received.
     * Rejects with a `NotificationError` on timeout, `auth_error` (marking a terminal auth error), socket error, or premature close; starts heartbeats and forwards subsequent non-`pong` frames after authentication.
     */
    private connectAndAuthenticate(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const ws = this.config.createSocket(this.config.gatewayUrl);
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
                reject(
                    new NotificationError(
                        `Gateway connection timed out (${this.config.connectTimeoutMs}ms)`,
                    ),
                );
            }, this.config.connectTimeoutMs);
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
                const authFrame: ClientToGatewayFrame = {
                    type: 'auth',
                    email: this.config.email,
                    password: this.config.password,
                    claimedChatIds: [...this.config.claimedChatIds],
                    clientId: this.config.clientId,
                };
                if (this.config.clientVersion !== undefined) {
                    authFrame.clientVersion = this.config.clientVersion;
                }
                ws.send(JSON.stringify(authFrame));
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
                        this.running = true;
                        this.reconnectAttempts = 0;
                        this.startHeartbeat(ws);
                        this.callbacks.onAuthOk(frame);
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

                if (frame.type !== 'pong') {
                    void this.callbacks.onFrame(frame);
                }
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

    /**
     * Starts the periodic ping timer for an authenticated WebSocket and terminates the socket if no inbound data arrives within `heartbeatTimeoutMs`.
     *
     * @param ws - Active authenticated WebSocket to monitor.
     */
    private startHeartbeat(ws: GatewayWebSocketLike): void {
        this.clearHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            if (this.stopping || this.socket !== ws || ws.readyState !== WebSocket.OPEN) {
                return;
            }
            if (Date.now() - this.lastInboundAt > this.config.heartbeatTimeoutMs) {
                log.warn(
                    `Gateway heartbeat timed out after ${this.config.heartbeatTimeoutMs}ms; terminating socket`,
                );
                try {
                    ws.terminate?.();
                } catch {
                    ws.close();
                }
                return;
            }
            ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }, this.config.heartbeatIntervalMs);
        this.heartbeatTimer.unref?.();
    }

    /**
     * Cleans up state when the active WebSocket closes, notifies `onDisconnect`, and schedules reconnection unless stopped or terminally failed.
     *
     * @param ws - WebSocket instance that closed; ignored if it is no longer the active socket.
     * @param code - WebSocket close status code.
     * @param reason - UTF-8 close reason string.
     */
    private handleDisconnect(ws: GatewayWebSocketLike, code: number, reason: string): void {
        if (this.socket !== ws) {
            return;
        }
        this.socket = undefined;
        this.running = false;
        this.clearHeartbeat();
        this.callbacks.onDisconnect(
            `Gateway connection closed (${code}${reason ? `: ${reason}` : ''})`,
        );

        if (this.stopping || this.terminalAuthError) {
            return;
        }
        this.scheduleReconnect();
    }

    /**
     * Schedules a single reconnection attempt with capped exponential backoff.
     * Does nothing if the session is stopping, hit a terminal auth error, or already has a pending reconnect timer; retries recursively on failure.
     */
    private scheduleReconnect(): void {
        if (this.stopping || this.terminalAuthError || this.reconnectTimer !== undefined) {
            return;
        }
        this.reconnectAttempts += 1;
        const delayMs = Math.min(
            this.config.maxReconnectDelayMs,
            this.config.reconnectDelayMs * 2 ** Math.min(this.reconnectAttempts - 1, 6),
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

    /**
     * Clears and unsets the active heartbeat interval timer if one exists.
     */
    private clearHeartbeat(): void {
        if (this.heartbeatTimer !== undefined) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
    }

    /**
     * Clears both the heartbeat interval timer and any pending reconnect timer.
     */
    private clearTimers(): void {
        this.clearHeartbeat();
        if (this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }
}
