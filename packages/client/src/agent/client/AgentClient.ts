import { methods } from '@agentclientprotocol/sdk';
import { logger } from '@bugrca/shared';
import { AgentError } from '../errors/AgentError';
import { PermissionPolicy } from '../policy/PermissionPolicy';
import { type AgentConfig, type ResolvedAgentConfig } from '../types/AgentConfig';
import {
    type AgentCapabilities,
    type CreateSessionOptions,
    type InitializeResponse,
    type LoadSessionOptions,
} from '../types/SessionTypes';
import { AcpTransport, type AcpTransportTarget } from './AcpTransport';
import { AgentSession, type AgentSessionMetadata } from './AgentSession';
import { resolveAgentConfig, validateAbsolutePath } from './presets';

const log = logger.tag('AgentClient');

/**
 * Resolves and validates the directory paths used when creating or loading a session.
 * Ensures the working directory and additional directories are non-empty absolute paths; falls back to the default working directory `defaultCwd` when `cwdInput` is not provided.
 *
 * @param cwdInput - Optional session working directory; `defaultCwd` is used when omitted.
 * @param additionalInput - Optional list of additional accessible directories; each entry is validated as an absolute path.
 * @param defaultCwd - Client default working directory, used as the fallback when `cwdInput` is undefined.
 * @returns An object with the validated working directory `cwd` and the optional `additionalDirectories` array.
 */
function resolveSessionPaths(
    cwdInput: string | undefined,
    additionalInput: readonly string[] | undefined,
    defaultCwd: string,
): { cwd: string; additionalDirectories: string[] | undefined } {
    const cwd = cwdInput !== undefined ? validateAbsolutePath(cwdInput, 'cwd') : defaultCwd;
    if (additionalInput === undefined) {
        return { cwd, additionalDirectories: undefined };
    }
    const validated = additionalInput.map((dir, index) =>
        validateAbsolutePath(dir, `additionalDirectories[${index}]`),
    );
    return { cwd, additionalDirectories: validated };
}

/**
 * Unified ACP (Agent Client Protocol) client facade that launches, handshakes with, and manages sessions against a generic ACP coding agent.
 */
export class AgentClient {
    private readonly config: ResolvedAgentConfig;
    private readonly permissionPolicy: PermissionPolicy;
    private readonly transport: AcpTransport;
    private readonly sessions = new Map<string, AgentSession>();
    private connectPromise: Promise<InitializeResponse> | undefined;

    /**
     * Creates an `AgentClient`, validates and completes the client config, and initializes the permission policy and the underlying ACP transport.
     *
     * @param config - Agent client config (`provider`, `cwd`, plus optional launch command, environment variables, timeouts, permission policy, and callbacks).
     * @param customTarget - Optional custom transport target (e.g. a `Stream` or `AgentApp` injected in tests); a subprocess is spawned when omitted.
     */
    constructor(config: AgentConfig, customTarget?: AcpTransportTarget) {
        this.config = resolveAgentConfig(config);
        this.permissionPolicy = new PermissionPolicy(
            config.permissionPolicy,
            config.onPermissionRequest,
        );
        this.transport = new AcpTransport(this.config, this.permissionPolicy, customTarget);
    }

    /**
     * Checks whether the client and the underlying ACP transport are connected and usable (no parameters).
     *
     * @returns `true` when connected, handshaken, and free of fatal errors; otherwise `false`.
     */
    isConnected(): boolean {
        return this.transport.isConnected;
    }

    /**
     * Returns the response of the most recent ACP `initialize` handshake (no parameters).
     *
     * @returns The `InitializeResponse` when connected; `undefined` when not yet connected or already closed.
     */
    getInitializeInfo(): InitializeResponse | undefined {
        return this.transport.getInitializeInfo();
    }

    /**
     * Returns the capabilities the connected agent declared during the initialize handshake (no parameters).
     *
     * @returns The `AgentCapabilities` object; `undefined` when not handshaken or no capabilities were declared.
     */
    getCapabilities(): AgentCapabilities | undefined {
        return this.transport.getInitializeInfo()?.agentCapabilities;
    }

    /**
     * Establishes the underlying transport connection and completes the ACP `initialize` handshake (no parameters).
     * Idempotent and de-duplicated under concurrency: reuses the result when already connected and shares the same `Promise` while a connection is in progress.
     *
     * @returns The `InitializeResponse` returned after a successful handshake.
     */
    async connect(): Promise<InitializeResponse> {
        const existing = this.transport.getInitializeInfo();
        if (this.transport.isConnected && existing) {
            return existing;
        }
        if (this.connectPromise) {
            return this.connectPromise;
        }

        this.connectPromise = this.transport.connect();
        try {
            return await this.connectPromise;
        } finally {
            this.connectPromise = undefined;
        }
    }

    /**
     * Creates a new conversation session on the connected agent.
     *
     * @param options - Optional session options: working directory `cwd`, `additionalDirectories`, attached `mcpServers`, and request timeout `timeoutMs`.
     * @returns An `AgentSession` handle bound to the newly generated `sessionId`.
     */
    async newSession(options: CreateSessionOptions = {}): Promise<AgentSession> {
        this.ensureConnected();

        const { cwd, additionalDirectories } = resolveSessionPaths(
            options.cwd,
            options.additionalDirectories,
            this.config.cwd,
        );

        const response = await this.transport.request(
            methods.agent.session.new,
            {
                cwd,
                mcpServers: options.mcpServers ? [...options.mcpServers] : [],
                ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
            },
            { timeoutMs: options.timeoutMs },
        );

        return this.createSessionHandle(response.sessionId, {
            modes: response.modes,
            configOptions: response.configOptions,
        });
    }

    /**
     * Loads an existing session by `sessionId`; validates the session ID, target paths, and the agent's `loadSession` capability first.
     *
     * @param options - Load options: required `sessionId`, plus optional `cwd`, `additionalDirectories`, `mcpServers`, and `timeoutMs`.
     * @returns An `AgentSession` handle bound to the given `sessionId`.
     */
    async loadSession(options: LoadSessionOptions): Promise<AgentSession> {
        this.ensureConnected();

        if (typeof options.sessionId !== 'string' || options.sessionId.trim().length === 0) {
            throw AgentError.validation('sessionId must be a non-empty string');
        }

        const capabilities = this.getCapabilities();
        if (capabilities?.loadSession !== true) {
            throw AgentError.capability(
                `Agent '${this.config.provider}' does not advertise loadSession capability`,
            );
        }

        const { cwd, additionalDirectories } = resolveSessionPaths(
            options.cwd,
            options.additionalDirectories,
            this.config.cwd,
        );

        const response = await this.transport.request(
            methods.agent.session.load,
            {
                sessionId: options.sessionId,
                cwd,
                mcpServers: options.mcpServers ? [...options.mcpServers] : [],
                ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
            },
            { timeoutMs: options.timeoutMs },
        );

        return this.createSessionHandle(options.sessionId, {
            modes: response.modes,
            configOptions: response.configOptions,
        });
    }

    /**
     * Disposes all created session handles and closes the underlying ACP transport and subprocess (no parameters).
     */
    async close(): Promise<void> {
        for (const session of [...this.sessions.values()]) {
            session.dispose();
        }
        this.sessions.clear();
        await this.transport.close();
        log.info(`AgentClient closed (${this.config.provider})`);
    }

    /**
     * Asserts that the client is connected; throws an `AgentError` of kind `state` otherwise (no parameters).
     */
    private ensureConnected(): void {
        if (!this.transport.isConnected) {
            throw AgentError.state('AgentClient is not connected; call connect() first');
        }
    }

    /**
     * Creates and registers an `AgentSession`; disposes any existing handle with the same `sessionId` first, and removes the map entry automatically when the session is disposed.
     *
     * @param sessionId - Unique ACP session identifier.
     * @param metadata - Optional session metadata (initial `modes` and `configOptions`).
     * @returns The newly created and registered `AgentSession`.
     */
    private createSessionHandle(
        sessionId: string,
        metadata?: AgentSessionMetadata,
    ): AgentSession {
        const previous = this.sessions.get(sessionId);
        if (previous) {
            previous.dispose();
        }
        const session = new AgentSession(sessionId, this.transport, metadata, (id) => {
            if (this.sessions.get(id) === session) {
                this.sessions.delete(id);
            }
        });
        this.sessions.set(sessionId, session);
        return session;
    }
}
