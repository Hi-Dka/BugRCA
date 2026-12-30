import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
    type AgentApp,
    type AgentNotificationMethod,
    type AgentNotificationParamsByMethod,
    type AgentRequestMethod,
    type AgentRequestParamsByMethod,
    type AgentRequestResponsesByMethod,
    type ClientConnection,
    type InitializeResponse,
    type SessionNotification,
    type Stream,
    client,
    methods,
    PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import { logger } from '@bugrca/shared';
import { AgentError } from '../errors/AgentError';
import { type PermissionPolicy } from '../policy/PermissionPolicy';
import { type ResolvedAgentConfig } from '../types/AgentConfig';
import { spawnAcpProcess, terminateAcpProcess } from './acpProcess';

const log = logger.tag('AcpTransport');

export type AcpTransportTarget = Stream | AgentApp;
export type SessionNotificationListener = (notification: SessionNotification) => void;

/**
 * Per-request execution options controlling timeout and cancellation for ACP agent requests.
 */
export interface AcpRequestOptions {
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
}

/**
 * Manages the low-level ACP JSON-RPC transport, optional agent subprocess lifecycle, permission delegation, and session update routing.
 */
export class AcpTransport {
    private child: ChildProcessWithoutNullStreams | undefined;
    private connection: ClientConnection | undefined;
    private initializeInfo: InitializeResponse | undefined;
    private terminalError: AgentError | undefined;
    private closing = false;
    private readonly sessionListeners = new Map<string, SessionNotificationListener>();

    /**
     * Creates an `AcpTransport` bound to a resolved agent configuration, permission policy, and optional custom transport target.
     *
     * @param config - Resolved agent configuration including launch command, environment, client info, and default timeout.
     * @param permissionPolicy - Policy used to evaluate incoming `session/request_permission` requests from the agent.
     * @param customTarget - Optional pre-built `Stream` or `AgentApp` transport target; spawns a subprocess when omitted.
     */
    constructor(
        private readonly config: ResolvedAgentConfig,
        private readonly permissionPolicy: PermissionPolicy,
        private readonly customTarget?: AcpTransportTarget,
    ) {}

    /**
     * Reports whether the transport has an active, non-aborted connection with a completed initialize handshake and no terminal error.
     *
     * @returns `true` if connected and healthy; otherwise `false`.
     */
    get isConnected(): boolean {
        return (
            this.connection !== undefined &&
            !this.connection.signal.aborted &&
            this.initializeInfo !== undefined &&
            this.terminalError === undefined
        );
    }

    /**
     * Returns the cached `InitializeResponse` from the most recent successful ACP initialize handshake.
     *
     * @returns The handshake response if connected, or `undefined` when disconnected or not yet initialized.
     */
    getInitializeInfo(): InitializeResponse | undefined {
        return this.initializeInfo;
    }

    /**
     * Registers a notification listener for `session/update` events matching a specific `sessionId`.
     *
     * @param sessionId - Session identifier to route notifications for.
     * @param listener - Callback invoked whenever a notification arrives for `sessionId`.
     * @returns An unregister function that removes `listener` if it is still the active listener for `sessionId`.
     */
    registerSessionListener(sessionId: string, listener: SessionNotificationListener): () => void {
        this.sessionListeners.set(sessionId, listener);
        return () => {
            if (this.sessionListeners.get(sessionId) === listener) {
                this.sessionListeners.delete(sessionId);
            }
        };
    }

    /**
     * Establishes the ACP connection (spawning the agent subprocess if no custom target was provided) and performs the `initialize` handshake.
     * Returns the cached `InitializeResponse` immediately if already connected; closes the transport and throws a normalized `AgentError` if initialization fails.
     *
     * @returns The `InitializeResponse` returned by the agent.
     */
    async connect(): Promise<InitializeResponse> {
        if (this.isConnected && this.initializeInfo) {
            return this.initializeInfo;
        }

        this.closing = false;
        this.terminalError = undefined;

        let target: AcpTransportTarget;
        if (this.customTarget) {
            target = this.customTarget;
        } else {
            const spawned = spawnAcpProcess(this.config, {
                isClosing: () => this.closing,
                onTerminalError: (err) => {
                    if (this.terminalError === undefined) {
                        this.terminalError = err;
                    }
                },
            });
            this.child = spawned.child;
            target = spawned.stream;
        }

        const app = client({ name: this.config.clientInfo.name })
            .onRequest(methods.client.session.requestPermission, async ({ params }) => {
                return this.permissionPolicy.evaluate(params);
            })
            .onNotification(methods.client.session.update, ({ params }) => {
                const listener = this.sessionListeners.get(params.sessionId);
                if (listener) {
                    listener(params);
                }
            });

        try {
            this.connection = 'readable' in target ? app.connect(target) : app.connect(target);
        } catch (err) {
            await this.cleanupProcess();
            throw AgentError.fromError(err, { prefix: 'Failed to connect ACP transport' });
        }

        void this.connection.closed.then(
            () => {
                if (!this.closing && this.terminalError === undefined && this.child) {
                    log.debug('ACP connection closed');
                }
            },
            (err: unknown) => {
                if (!this.closing && this.terminalError === undefined) {
                    this.terminalError = AgentError.fromError(err, {
                        prefix: 'ACP connection failed',
                    });
                }
            },
        );

        try {
            const initRes = await this.request(methods.agent.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                clientInfo: this.config.clientInfo,
                clientCapabilities: {},
            });
            this.initializeInfo = initRes;
            log.info(
                `ACP initialized (${this.config.provider}): ${initRes.agentInfo?.name ?? 'unknown'} ${initRes.agentInfo?.version ?? ''} (protocol v${initRes.protocolVersion})`,
            );
            return initRes;
        } catch (err) {
            const normalized = await this.normalizeFailure(err, 'ACP initialize failed');
            await this.close();
            throw normalized;
        }
    }

    /**
     * Sends an ACP request to the connected agent with timeout enforcement and optional external abort handling.
     * Throws an `AgentError` of kind `state`, `timeout`, or a normalized transport/protocol error if disconnected, aborted, timed out, or failed.
     *
     * @param method - ACP agent request method name.
     * @param params - Request payload corresponding to `method`.
     * @param options - Optional request overrides for `timeoutMs` and cancellation `signal`.
     * @returns The agent response payload for `method`.
     */
    async request<Method extends AgentRequestMethod>(
        method: Method,
        params: AgentRequestParamsByMethod[Method],
        options?: AcpRequestOptions,
    ): Promise<AgentRequestResponsesByMethod[Method]> {
        if (!this.connection) {
            throw AgentError.state('ACP transport is not connected');
        }
        if (this.terminalError) {
            throw this.terminalError;
        }

        const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
        const controller = new AbortController();
        let timedOut = false;

        const onExternalAbort = (): void => {
            controller.abort(options?.signal?.reason);
        };

        if (options?.signal) {
            if (options.signal.aborted) {
                throw AgentError.state(`ACP request '${method}' aborted before sending`);
            }
            options.signal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort(AgentError.timeout(method, timeoutMs));
        }, timeoutMs);
        timer.unref?.();

        try {
            return await this.connection.agent.request(method, params, {
                cancellationSignal: controller.signal,
                stopWaitingOnCancel: true,
            });
        } catch (err) {
            if (timedOut) {
                throw AgentError.timeout(method, timeoutMs);
            }
            if (options?.signal?.aborted) {
                throw AgentError.state(`ACP request '${method}' was aborted`);
            }
            throw await this.normalizeFailure(err, `ACP request '${method}' failed`);
        } finally {
            clearTimeout(timer);
            options?.signal?.removeEventListener('abort', onExternalAbort);
        }
    }

    /**
     * Sends a one-way ACP notification to the connected agent.
     * Throws an `AgentError` if the transport is disconnected, has a terminal error, or fails to deliver the notification.
     *
     * @param method - ACP agent notification method name.
     * @param params - Notification payload corresponding to `method`.
     */
    async notify<Method extends AgentNotificationMethod>(
        method: Method,
        params: AgentNotificationParamsByMethod[Method],
    ): Promise<void> {
        if (!this.connection) {
            throw AgentError.state('ACP transport is not connected');
        }
        if (this.terminalError) {
            throw this.terminalError;
        }
        try {
            await this.connection.agent.notify(method, params);
        } catch (err) {
            throw await this.normalizeFailure(err, `ACP notification '${method}' failed`);
        }
    }

    /**
     * Closes the ACP connection, clears registered session listeners and handshake state, and terminates any spawned agent subprocess.
     * Idempotent when called multiple times or while already closing.
     */
    async close(): Promise<void> {
        if (this.closing) {
            return;
        }
        this.closing = true;
        this.sessionListeners.clear();

        if (this.connection) {
            try {
                this.connection.close();
            } catch (err) {
                log.debug(`Error closing ACP connection: ${String(err)}`);
            }
            this.connection = undefined;
        }

        this.initializeInfo = undefined;
        await this.cleanupProcess();
    }

    /**
     * Converts a transport failure into an `AgentError`, briefly waiting for a pending subprocess error event when the stream closes unexpectedly.
     *
     * @param err - Caught error value from the connection or request layer.
     * @param prefix - Diagnostic prefix prepended when wrapping non-`AgentError` values.
     * @returns The existing terminal `AgentError`, the original `AgentError`, or a newly wrapped `AgentError`.
     */
    private async normalizeFailure(err: unknown, prefix: string): Promise<AgentError> {
        if (err instanceof AgentError) {
            return err;
        }

        // ChildProcess 'error' (e.g. ENOENT) can fire one tick after stdout closes the stream.
        if (
            !this.terminalError &&
            !this.closing &&
            this.child &&
            err instanceof Error &&
            err.message === 'ACP connection closed'
        ) {
            await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 15);
                t.unref?.();
            });
        }

        if (this.terminalError) {
            return this.terminalError;
        }

        return AgentError.fromError(err, { prefix });
    }

    /**
     * Clears the tracked child process reference and terminates the subprocess if it is still running.
     */
    private async cleanupProcess(): Promise<void> {
        const child = this.child;
        this.child = undefined;
        await terminateAcpProcess(child);
    }
}
