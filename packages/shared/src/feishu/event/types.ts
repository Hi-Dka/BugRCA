import type { LiteralUnionString } from '../../utils';

export type GroupRole = 'owner' | 'collaborator';

/**
 * Represents normalized identity metadata for a Feishu message sender or event operator.
 */
export interface MessageSender {
    openId?: string;
    userId?: string;
    unionId?: string;
    senderType?: string;
    tenantKey?: string;
}

/**
 * Represents a single normalized `@` mention entry extracted from a Feishu message event.
 */
export interface MessageMention {
    key: string;
    name?: string;
    openId?: string;
    userId?: string;
    unionId?: string;
    tenantKey?: string;
    mentionedType?: string;
}

/**
 * Represents a normalized inbound Feishu `im.message.receive_v1` event delivered to message handlers.
 */
export interface MessageEvent {
    /** Feishu message ID */
    messageId: string;
    /** Root message ID of the reply/thread chain when present */
    rootId?: string;
    /** Parent message ID directly quoted/replied to when present */
    parentId?: string;
    /** Thread ID (`omt_*`) when the message belongs to a thread */
    threadId?: string;
    /** Chat ID where the message was received */
    chatId: string;
    /** Chat type: 'p2p' (direct message) or 'group' (group chat) */
    chatType: LiteralUnionString<'p2p' | 'group'>;
    /** Message type: text, post, image, etc. */
    messageType: string;
    /** Parsed text string if messageType is 'text' */
    text?: string;
    /** Raw content payload string */
    content: string;
    /** Mention entries from `im.message.receive_v1` */
    mentions?: MessageMention[];
    /** Information about the sender */
    sender?: MessageSender;
    /** Tenant key of the message or sender when present */
    tenantKey?: string;
    /** Bot's own `open_id` attached by gateway or Feishu runtime */
    botOpenId?: string;
    /** Role of the sender inside a bound group chat (`owner` vs `collaborator`) */
    senderRole?: GroupRole;
    /** Timestamp when message was created */
    createTime?: string;
    /** Full raw event received from Feishu SDK */
    raw: unknown;
}

/**
 * Represents a normalized inbound Feishu `card.action.trigger` callback event delivered to card action handlers.
 */
export interface CardActionEvent {
    /** Open ID of the user triggering the action */
    openId?: string;
    /** User ID of the user triggering the action */
    userId?: string;
    /** Union ID of the user triggering the action */
    unionId?: string;
    /** Tenant key associated with the callback when present */
    tenantKey?: string;
    /** Target message ID holding the card */
    messageId?: string;
    /** Target chat ID holding the card */
    chatId?: string;
    /** Bot's own `open_id` attached by gateway or Feishu runtime */
    botOpenId?: string;
    /** Role of the operator inside a bound group chat (`owner` vs `collaborator`) */
    senderRole?: GroupRole;
    /** Custom key-value pairs assigned to the clicked button/action */
    actionValue?: Record<string, unknown>;
    /** Tag of the action element (e.g. 'button') */
    actionTag?: string;
    /** Full raw event payload from Feishu */
    raw: unknown;
}

/**
 * Represents a normalized inbound Feishu `im.chat.member.bot.added_v1` event emitted when the bot joins a chat.
 */
export interface BotAddedEvent {
    chatId: string;
    chatName?: string;
    external?: boolean;
    tenantKey?: string;
    operatorTenantKey?: string;
    operator?: MessageSender;
    raw: unknown;
}

export type MessageHandler = (event: MessageEvent) => Promise<void> | void;
export type CardActionHandler = (
    event: CardActionEvent,
) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
export type BotAddedHandler = (event: BotAddedEvent) => Promise<void> | void;
