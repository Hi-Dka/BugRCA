import * as lark from '@larksuiteoapi/node-sdk';
import { isRecord } from '../../utils';
import { logger } from '../../utils/logger';
import { type LarkManager } from '../client/LarkManager';
import {
    parseBotAddedEvent,
    parseCardActionEvent,
    parseMessageEvent,
    parseP2pChatEnteredEvent,
} from './parsers';
import {
    type BotAddedHandler,
    type CardActionHandler,
    type MessageHandler,
    type P2pChatEnteredHandler,
} from './types';

const log = logger.tag('EventReceiver');

const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_DEDUP_MAX_ENTRIES = 2000;

export interface EventReceiverOptions {
    dedupTtlMs?: number | undefined;
    dedupMaxEntries?: number | undefined;
    now?: (() => number) | undefined;
}

export class EventReceiver {
    private readonly messageHandlers = new Set<MessageHandler>();
    private readonly cardActionHandlers = new Set<CardActionHandler>();
    private readonly botAddedHandlers = new Set<BotAddedHandler>();
    private readonly p2pChatEnteredHandlers = new Set<P2pChatEnteredHandler>();
    private readonly seenMessageIds = new Map<string, number>();
    private readonly dedupTtlMs: number;
    private readonly dedupMaxEntries: number;
    private readonly now: () => number;
    private running = false;
    private startPromise: Promise<void> | undefined = undefined;

    constructor(
        private readonly larkManager: LarkManager,
        options: EventReceiverOptions = {},
    ) {
        this.dedupTtlMs = options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;
        this.dedupMaxEntries = options.dedupMaxEntries ?? DEFAULT_DEDUP_MAX_ENTRIES;
        this.now = options.now ?? Date.now;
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

    onBotAdded(handler: BotAddedHandler): () => void {
        this.botAddedHandlers.add(handler);
        return () => {
            this.botAddedHandlers.delete(handler);
        };
    }

    onP2pChatEntered(handler: P2pChatEnteredHandler): () => void {
        this.p2pChatEnteredHandlers.add(handler);
        return () => {
            this.p2pChatEnteredHandlers.delete(handler);
        };
    }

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
            'im.chat.access_event.bot_p2p_chat_entered_v1': async (data: unknown) => {
                log.debug('Received im.chat.access_event.bot_p2p_chat_entered_v1 event');
                try {
                    const event = parseP2pChatEnteredEvent(data);
                    for (const handler of this.p2pChatEnteredHandlers) {
                        try {
                            await handler(event);
                        } catch (handlerErr) {
                            log.error(`Error in bot_p2p_chat_entered handler: ${String(handlerErr)}`);
                        }
                    }
                } catch (err) {
                    log.error(
                        `Failed to process im.chat.access_event.bot_p2p_chat_entered_v1: ${String(err)}`,
                    );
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

    isRunning(): boolean {
        return this.running;
    }

    getConnectionStatus(): lark.WSConnectionStatus {
        return this.larkManager.getConnectionStatus();
    }
}
