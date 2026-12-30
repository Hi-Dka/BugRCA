import * as lark from '@larksuiteoapi/node-sdk';
import { isRecord, logger } from '@bugrca/shared';
import {
    parseBotAddedEvent,
    parseCardActionEvent,
    parseMessageEvent,
    type BotAddedHandler,
    type CardActionHandler,
    type MessageHandler,
} from '@bugrca/shared';
import { type LarkManager } from './LarkManager';

const log = logger.tag('EventReceiver');

const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_DEDUP_MAX_ENTRIES = 2000;

/**
 * Configures message deduplication behavior and the clock source for `EventReceiver`.
 */
export interface EventReceiverOptions {
    dedupTtlMs?: number | undefined;
    dedupMaxEntries?: number | undefined;
    now?: (() => number) | undefined;
}

/**
 * Receives Feishu WebSocket events, deduplicates incoming messages, and dispatches normalized events to registered handlers.
 */
export class EventReceiver {
    private readonly messageHandlers = new Set<MessageHandler>();
    private readonly cardActionHandlers = new Set<CardActionHandler>();
    private readonly botAddedHandlers = new Set<BotAddedHandler>();
    private readonly seenMessageIds = new Map<string, number>();
    private readonly dedupTtlMs: number;
    private readonly dedupMaxEntries: number;
    private readonly now: () => number;
    private running = false;
    private startPromise: Promise<void> | undefined = undefined;

    /**
     * Creates an `EventReceiver` bound to the given `LarkManager` with configurable message deduplication settings.
     *
     * @param larkManager - Manager providing the Feishu WebSocket client and connection status.
     * @param options - Optional deduplication TTL, maximum cache size, and custom clock function.
     */
    constructor(
        private readonly larkManager: LarkManager,
        options: EventReceiverOptions = {},
    ) {
        this.dedupTtlMs = options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;
        this.dedupMaxEntries = options.dedupMaxEntries ?? DEFAULT_DEDUP_MAX_ENTRIES;
        this.now = options.now ?? Date.now;
    }

    /**
     * Registers a handler for inbound Feishu `im.message.receive_v1` events.
     *
     * @param handler - Callback invoked for each non-duplicate normalized `MessageEvent`.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onMessage(handler: MessageHandler): () => void {
        this.messageHandlers.add(handler);
        return () => {
            this.messageHandlers.delete(handler);
        };
    }

    /**
     * Registers a handler for inbound Feishu `card.action.trigger` callback events.
     *
     * @param handler - Callback invoked for each normalized `CardActionEvent`; the first handler returning a record provides the callback response.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onCardAction(handler: CardActionHandler): () => void {
        this.cardActionHandlers.add(handler);
        return () => {
            this.cardActionHandlers.delete(handler);
        };
    }

    /**
     * Registers a handler for inbound Feishu `im.chat.member.bot.added_v1` events.
     *
     * @param handler - Callback invoked when the bot is added to a chat.
     * @returns An unsubscribe function that removes the registered handler.
     */
    onBotAdded(handler: BotAddedHandler): () => void {
        this.botAddedHandlers.add(handler);
        return () => {
            this.botAddedHandlers.delete(handler);
        };
    }

    /**
     * Starts the Feishu WebSocket event receiver and registers event dispatchers.
     * Idempotent when already running and deduplicates concurrent `start()` calls by sharing the in-flight promise.
     */
    async start(): Promise<void> {
        if (this.running) {
            log.warn('EventReceiver WebSocket is already running');
            return;
        }
        if (this.startPromise) {
            return this.startPromise;
        }

        this.startPromise = this.doStart();
        try {
            await this.startPromise;
        } finally {
            this.startPromise = undefined;
        }
    }

    /**
     * Creates the Feishu `EventDispatcher`, binds message, card action, and bot-added handlers, and starts the underlying WebSocket client.
     * Re-throws any WebSocket startup error after resetting the `running` flag to `false`.
     */
    private async doStart(): Promise<void> {
        log.info('Starting Feishu WebSocket EventReceiver');

        const eventDispatcher = new lark.EventDispatcher({});

        eventDispatcher.register({
            'im.message.receive_v1': async (data: unknown) => {
                log.debug('Received im.message.receive_v1 event');
                try {
                    const event = parseMessageEvent(data);
                    if (this.isDuplicateMessage(event.messageId)) {
                        log.debug(`Dropped duplicate im.message.receive_v1 event: ${event.messageId}`);
                        return;
                    }

                    for (const handler of this.messageHandlers) {
                        try {
                            await handler(event);
                        } catch (handlerErr) {
                            log.error(`Error in message handler: ${String(handlerErr)}`);
                        }
                    }
                } catch (err) {
                    log.error(`Failed to process im.message.receive_v1: ${String(err)}`);
                }
            },
            'card.action.trigger': async (data: unknown) => {
                log.debug('Received card.action.trigger event');
                try {
                    const event = parseCardActionEvent(data);
                    let firstResponse: Record<string, unknown> | undefined;

                    for (const handler of this.cardActionHandlers) {
                        try {
                            const result = await handler(event);
                            if (firstResponse === undefined && isRecord(result)) {
                                firstResponse = result;
                            }
                        } catch (handlerErr) {
                            log.error(`Error in card action handler: ${String(handlerErr)}`);
                        }
                    }

                    return firstResponse;
                } catch (err) {
                    log.error(`Failed to process card.action.trigger: ${String(err)}`);
                    return undefined;
                }
            },
            'im.chat.member.bot.added_v1': async (data: unknown) => {
                log.debug('Received im.chat.member.bot.added_v1 event');
                try {
                    const event = parseBotAddedEvent(data);
                    for (const handler of this.botAddedHandlers) {
                        try {
                            await handler(event);
                        } catch (handlerErr) {
                            log.error(`Error in bot.added handler: ${String(handlerErr)}`);
                        }
                    }
                } catch (err) {
                    log.error(`Failed to process im.chat.member.bot.added_v1: ${String(err)}`);
                }
            },
        });

        const wsClient = this.larkManager.getWSClient();

        try {
            await wsClient.start({ eventDispatcher });
            this.running = true;
            log.info('Feishu WebSocket EventReceiver started');
        } catch (err) {
            this.running = false;
            log.error(`Failed to start Feishu WebSocket client: ${String(err)}`);
            throw err;
        }
    }

    /**
     * Stops the WebSocket event receiver, clears the message deduplication cache, and closes the underlying WebSocket client.
     */
    async stop(): Promise<void> {
        if (!this.running && !this.startPromise) {
            return;
        }
        log.info('Stopping EventReceiver');
        this.running = false;
        this.startPromise = undefined;
        this.seenMessageIds.clear();
        await this.larkManager.closeWSClient();
    }

    /**
     * Checks whether a message ID was already seen within the deduplication TTL window and records it otherwise.
     * Evicts expired entries and the oldest entry when the cache reaches `dedupMaxEntries`.
     *
     * @param messageId - Feishu message ID to check and record.
     * @returns `true` if `messageId` is non-empty and still active in the deduplication cache; otherwise `false`.
     */
    private isDuplicateMessage(messageId: string): boolean {
        if (!messageId) {
            return false;
        }
        const nowMs = this.now();
        const existingExpiresAt = this.seenMessageIds.get(messageId);
        if (existingExpiresAt !== undefined) {
            if (existingExpiresAt > nowMs) {
                return true;
            }
            this.seenMessageIds.delete(messageId);
        }

        for (const [key, expiresAt] of this.seenMessageIds) {
            if (expiresAt <= nowMs) {
                this.seenMessageIds.delete(key);
            } else {
                break;
            }
        }

        while (this.seenMessageIds.size >= this.dedupMaxEntries) {
            const oldestKey = this.seenMessageIds.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            this.seenMessageIds.delete(oldestKey);
        }

        this.seenMessageIds.set(messageId, nowMs + this.dedupTtlMs);
        return false;
    }

    /**
     * Returns whether the WebSocket event receiver is currently running.
     *
     * @returns `true` if the receiver has started and has not been stopped; otherwise `false`.
     */
    isRunning(): boolean {
        return this.running;
    }

    /**
     * Returns the current Feishu WebSocket connection status from `larkManager`.
     *
     * @returns The current `lark.WSConnectionStatus` reported by `LarkManager`.
     */
    getConnectionStatus(): lark.WSConnectionStatus {
        return this.larkManager.getConnectionStatus();
    }
}
