import { methods } from '@agentclientprotocol/sdk';
import { logger } from '@bugrca/shared';
import { AgentError } from '../errors/AgentError';
import {
    type ContentBlock,
    type PromptOptions,
    type PromptResult,
    type SessionConfigOption,
    type SessionModeState,
    type SessionNotification,
    type SessionUpdate,
    type SessionUpdateHandler,
} from '../types/SessionTypes';
import { type AcpTransport } from './AcpTransport';

const log = logger.tag('AgentSession');

/**
 * Initial session metadata returned by the agent when creating or loading a session.
 */
export interface AgentSessionMetadata {
    modes?: SessionModeState | null | undefined;
    configOptions?: readonly SessionConfigOption[] | null | undefined;
}

/**
 * Mutable accumulator storing updates, text chunks, thoughts, and tool-boundary state for a single in-flight prompt turn.
 */
interface ActiveTurnBuffer {
    updates: SessionUpdate[];
    text: string;
    thoughts: string;
    sawToolBoundary: boolean;
}

/**
 * Normalizes the various prompt input formats into a `ContentBlock` array, as required by the ACP `session/prompt` protocol.
 *
 * @param input - Prompt input: a plain string, a single `ContentBlock`, or a readonly `ContentBlock` array.
 * @returns The normalized `ContentBlock[]` (a string is wrapped as a text block `{ type: 'text', text: input }`).
 */
function normalizePromptBlocks(
    input: string | ContentBlock | readonly ContentBlock[],
): ContentBlock[] {
    if (typeof input === 'string') {
        return [{ type: 'text', text: input }];
    }
    if (Array.isArray(input)) {
        return [...input];
    }
    return [input as ContentBlock];
}

/**
 * An active ACP conversation session bound to a single `sessionId`; handles prompt turns, incremental output aggregation, event dispatch, and lifecycle cleanup.
 */
export class AgentSession {
    public readonly modes: SessionModeState | undefined;
    public readonly configOptions: SessionConfigOption[] | undefined;

    private readonly updateHandlers = new Set<SessionUpdateHandler>();
    private readonly unregisterListener: () => void;
    private dispatchChain: Promise<void> = Promise.resolve();
    private activeTurn: ActiveTurnBuffer | undefined;
    private disposed = false;

    /**
     * Creates an `AgentSession`, stores the session metadata, and registers a push listener for this `sessionId` on the transport.
     *
     * @param sessionId - Unique identifier of this session.
     * @param transport - Underlying ACP transport, used to send requests/notifications and subscribe to session pushes.
     * @param metadata - Optional session metadata (`modes` and `configOptions`); defaults to an empty object.
     * @param onDispose - Optional callback fired on `dispose()` so the owner can clean up its mapping.
     */
    constructor(
        public readonly sessionId: string,
        private readonly transport: AcpTransport,
        metadata: AgentSessionMetadata = {},
        private readonly onDispose?: (sessionId: string) => void,
    ) {
        this.modes = metadata.modes ?? undefined;
        this.configOptions = metadata.configOptions ? [...metadata.configOptions] : undefined;
        this.unregisterListener = this.transport.registerSessionListener(
            sessionId,
            (notification) => {
                this.handleNotification(notification);
            },
        );
    }

    /**
     * Whether this session has been disposed (no parameters).
     *
     * @returns `true` when disposed; `false` while still usable.
     */
    get isDisposed(): boolean {
        return this.disposed;
    }

    /**
     * Registers an incremental update callback that receives message chunks, thoughts, and tool-call status pushed by the agent.
     *
     * @param handler - Listener receiving `SessionNotification` (may be synchronous or return a `Promise`).
     * @returns A no-argument function that unregisters the listener.
     */
    onUpdate(handler: SessionUpdateHandler): () => void {
        if (this.disposed) {
            throw AgentError.state(`Session '${this.sessionId}' is already disposed`);
        }
        this.updateHandlers.add(handler);
        return () => {
            this.updateHandlers.delete(handler);
        };
    }

    /**
     * Sends one prompt turn to this session and waits for completion (concurrent in-flight turns on one session are not supported).
     * Text and thought deltas are aggregated and all updates are recorded; an external `AbortSignal` can cancel the turn, and a cancel notification is sent automatically on timeout.
     *
     * @param input - Prompt content: a plain string, a single `ContentBlock`, or a `ContentBlock` array.
     * @param options - Optional turn controls: request timeout `timeoutMs` and external abort `signal`.
     * @returns The full `PromptResult` of this turn (`stopReason`, concatenated `text`, `thoughts`, the `updates` sequence, and the raw `response`).
     */
    async prompt(
        input: string | ContentBlock | readonly ContentBlock[],
        options?: PromptOptions,
    ): Promise<PromptResult> {
        if (this.disposed) {
            throw AgentError.state(`Session '${this.sessionId}' is already disposed`);
        }
        if (this.activeTurn) {
            throw AgentError.state(`Session '${this.sessionId}' already has an active prompt turn`);
        }

        const blocks = normalizePromptBlocks(input);
        const turn: ActiveTurnBuffer = {
            updates: [],
            text: '',
            thoughts: '',
            sawToolBoundary: false,
        };
        this.activeTurn = turn;

        let abortRequested = false;
        const onAbort = (): void => {
            abortRequested = true;
            void this.cancel().catch((err: unknown) => {
                log.debug(
                    `Failed to send cancel during abort for ${this.sessionId}: ${String(err)}`,
                );
            });
        };

        if (options?.signal) {
            if (options.signal.aborted) {
                this.activeTurn = undefined;
                throw AgentError.state(
                    `Prompt for session '${this.sessionId}' aborted before start`,
                );
            }
            options.signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
            const response = await this.transport.request(
                methods.agent.session.prompt,
                {
                    sessionId: this.sessionId,
                    prompt: blocks,
                },
                options,
            );

            await this.dispatchChain;

            return {
                sessionId: this.sessionId,
                stopReason: response.stopReason,
                text: turn.text,
                thoughts: turn.thoughts,
                updates: turn.updates,
                response,
            };
        } catch (err) {
            if (err instanceof AgentError && err.kind === 'timeout' && !abortRequested) {
                try {
                    await this.cancel();
                } catch (cancelErr) {
                    log.debug(
                        `Failed to send session/cancel after timeout for ${this.sessionId}: ${String(cancelErr)}`,
                    );
                }
            }
            await this.dispatchChain;
            throw err;
        } finally {
            options?.signal?.removeEventListener('abort', onAbort);
            this.activeTurn = undefined;
        }
    }

    /**
     * Sends a `session/cancel` notification asking the agent to abort in-progress generation or tool execution for this session (no parameters).
     */
    async cancel(): Promise<void> {
        if (this.disposed) {
            throw AgentError.state(`Session '${this.sessionId}' is already disposed`);
        }
        await this.transport.notify(methods.agent.session.cancel, {
            sessionId: this.sessionId,
        });
    }

    /**
     * Disposes this session (idempotent): unregisters the transport listener, clears all update callbacks, and fires `onDispose` (no parameters).
     */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.unregisterListener();
        this.updateHandlers.clear();
        this.activeTurn = undefined;
        this.onDispose?.(this.sessionId);
    }

    /**
     * Handles a `session/update` notification received from the transport:
     * if a turn is in progress, records the update and appends message/thought deltas; then notifies registered listeners asynchronously, in order.
     *
     * @param notification - The `SessionNotification` delivered by the transport.
     */
    private handleNotification(notification: SessionNotification): void {
        if (this.disposed) {
            return;
        }

        const { update } = notification;
        if (this.activeTurn) {
            this.activeTurn.updates.push(update);
            if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
                if (
                    this.activeTurn.sawToolBoundary &&
                    this.activeTurn.text.length > 0 &&
                    !this.activeTurn.text.endsWith('\n')
                ) {
                    this.activeTurn.text += '\n\n';
                }
                this.activeTurn.sawToolBoundary = false;
                this.activeTurn.text += update.content.text;
            } else if (
                update.sessionUpdate === 'tool_call' ||
                update.sessionUpdate === 'tool_call_update'
            ) {
                this.activeTurn.sawToolBoundary = true;
            } else if (
                update.sessionUpdate === 'agent_thought_chunk' &&
                update.content.type === 'text'
            ) {
                this.activeTurn.thoughts += update.content.text;
            }
        }

        if (this.updateHandlers.size === 0) {
            return;
        }

        const handlers = [...this.updateHandlers];
        this.dispatchChain = this.dispatchChain.then(async () => {
            for (const handler of handlers) {
                if (this.disposed) {
                    return;
                }
                try {
                    await handler(notification);
                } catch (err) {
                    log.error(
                        `Error in session update handler (${this.sessionId}): ${String(err)}`,
                    );
                }
            }
        });
    }
}
