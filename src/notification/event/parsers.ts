import {
    ParseError,
    asRecord,
    isRecord,
    optional,
    parseArray,
    parseShape,
    parseString,
    type Parser,
} from '../../utils';
import type {
    BotAddedEvent,
    CardActionEvent,
    MessageEvent,
    MessageMention,
    MessageSender,
    P2pChatEnteredEvent,
} from './types';

interface RawSenderId {
    open_id?: string;
    user_id?: string;
    union_id?: string;
}

interface RawMention {
    key: string;
    id?: RawSenderId;
    name?: string;
    mentioned_type?: string;
    tenant_key?: string;
}

interface RawMessageFields {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    chat_id: string;
    chat_type: string;
    message_type: string;
    content: string;
    mentions?: RawMention[];
    create_time?: string;
}

interface RawSender {
    sender_id?: RawSenderId;
    sender_type?: string;
    tenant_key?: string;
}

interface RawMessageEnvelope {
    tenant_key?: string;
    message: RawMessageFields;
    sender?: RawSender;
}

interface RawCardContext {
    open_message_id?: string;
    open_chat_id?: string;
}

interface RawCardOperator {
    open_id?: string;
    user_id?: string;
    union_id?: string;
}

interface RawCardActionBlock {
    tag?: string;
    value?: Record<string, unknown>;
}

interface RawCardActionTrigger {
    context?: RawCardContext;
    operator?: RawCardOperator;
    action?: RawCardActionBlock;
    tenant_key?: string;
    open_message_id?: string;
    open_chat_id?: string;
    open_id?: string;
    user_id?: string;
    union_id?: string;
}

interface RawLocalizedNames {
    zh_cn?: string;
    en_us?: string;
    ja_jp?: string;
}

interface RawBotAddedEnvelope {
    chat_id: string;
    tenant_key?: string;
    operator_tenant_key?: string;
    operator_id?: RawSenderId;
    external?: boolean;
    name?: string;
    i18n_names?: RawLocalizedNames;
}

interface RawP2pChatEnteredEnvelope {
    chat_id: string;
    tenant_key?: string;
    operator_id?: RawSenderId;
    last_message_id?: string;
    last_message_create_time?: string;
}

const parseBoolean: Parser<boolean> = (value: unknown, path: string): boolean => {
    if (typeof value !== 'boolean') {
        throw new ParseError(path, 'boolean', value);
    }
    return value;
};

const parseRawSenderId = parseShape<RawSenderId>({
    open_id: optional(parseString),
    user_id: optional(parseString),
    union_id: optional(parseString),
});

const parseRawMention = parseShape<RawMention>({
    key: parseString,
    id: optional(parseRawSenderId),
    name: optional(parseString),
    mentioned_type: optional(parseString),
    tenant_key: optional(parseString),
});

const parseRawMessage = parseShape<RawMessageFields>({
    message_id: parseString,
    root_id: optional(parseString),
    parent_id: optional(parseString),
    thread_id: optional(parseString),
    chat_id: parseString,
    chat_type: parseString,
    message_type: parseString,
    content: parseString,
    mentions: optional(parseArray(parseRawMention)),
    create_time: optional(parseString),
});

const parseRawSender = parseShape<RawSender>({
    sender_id: optional(parseRawSenderId),
    sender_type: optional(parseString),
    tenant_key: optional(parseString),
});

const parseRawMessageEnvelope = parseShape<RawMessageEnvelope>({
    tenant_key: optional(parseString),
    message: parseRawMessage,
    sender: optional(parseRawSender),
});

const parseRawCardContext = parseShape<RawCardContext>({
    open_message_id: optional(parseString),
    open_chat_id: optional(parseString),
});

const parseRawCardOperator = parseShape<RawCardOperator>({
    open_id: optional(parseString),
    user_id: optional(parseString),
    union_id: optional(parseString),
});

function parseActionValue(value: unknown, path: string): Record<string, unknown> {
    if (typeof value === 'string') {
        try {
            const parsed: unknown = JSON.parse(value);
            return asRecord(parsed, path);
        } catch {
            return asRecord(value, path);
        }
    }
    return asRecord(value, path);
}

const parseRawCardActionBlock = parseShape<RawCardActionBlock>({
    tag: optional(parseString),
    value: optional(parseActionValue),
});

const parseRawCardActionTrigger = parseShape<RawCardActionTrigger>({
    context: optional(parseRawCardContext),
    operator: optional(parseRawCardOperator),
    action: optional(parseRawCardActionBlock),
    tenant_key: optional(parseString),
    open_message_id: optional(parseString),
    open_chat_id: optional(parseString),
    open_id: optional(parseString),
    user_id: optional(parseString),
    union_id: optional(parseString),
});

const parseRawLocalizedNames = parseShape<RawLocalizedNames>({
    zh_cn: optional(parseString),
    en_us: optional(parseString),
    ja_jp: optional(parseString),
});

const parseRawBotAddedEnvelope = parseShape<RawBotAddedEnvelope>({
    chat_id: parseString,
    tenant_key: optional(parseString),
    operator_tenant_key: optional(parseString),
    operator_id: optional(parseRawSenderId),
    external: optional(parseBoolean),
    name: optional(parseString),
    i18n_names: optional(parseRawLocalizedNames),
});

const parseRawP2pChatEnteredEnvelope = parseShape<RawP2pChatEnteredEnvelope>({
    chat_id: parseString,
    tenant_key: optional(parseString),
    operator_id: optional(parseRawSenderId),
    last_message_id: optional(parseString),
    last_message_create_time: optional(parseString),
});

function extractTextContent(content: string): string | undefined {
    try {
        const parsed: unknown = JSON.parse(content);
        if (isRecord(parsed) && typeof parsed['text'] === 'string') {
            return parsed['text'];
        }
        return undefined;
    } catch {
        return content;
    }
}

function buildSenderFromIds(
    rawIds: RawSenderId | undefined,
    extra?: { senderType?: string | undefined; tenantKey?: string | undefined },
): MessageSender | undefined {
    if (!rawIds && !extra?.senderType && !extra?.tenantKey) {
        return undefined;
    }

    const sender: MessageSender = {};
    if (rawIds?.open_id !== undefined) sender.openId = rawIds.open_id;
    if (rawIds?.user_id !== undefined) sender.userId = rawIds.user_id;
    if (rawIds?.union_id !== undefined) sender.unionId = rawIds.union_id;
    if (extra?.senderType !== undefined) sender.senderType = extra.senderType;
    if (extra?.tenantKey !== undefined) sender.tenantKey = extra.tenantKey;

    return Object.keys(sender).length > 0 ? sender : undefined;
}

function buildMessageMentions(rawMentions: readonly RawMention[] | undefined): MessageMention[] | undefined {
    if (!rawMentions || rawMentions.length === 0) {
        return undefined;
    }
    return rawMentions.map((item) => {
        const mention: MessageMention = { key: item.key };
        if (item.name !== undefined) mention.name = item.name;
        if (item.id?.open_id !== undefined) mention.openId = item.id.open_id;
        if (item.id?.user_id !== undefined) mention.userId = item.id.user_id;
        if (item.id?.union_id !== undefined) mention.unionId = item.id.union_id;
        if (item.tenant_key !== undefined) mention.tenantKey = item.tenant_key;
        if (item.mentioned_type !== undefined) mention.mentionedType = item.mentioned_type;
        return mention;
    });
}

/**
 * Validates and normalizes an inbound Feishu `im.message.receive_v1` payload.
 */
export function parseMessageEvent(raw: unknown): MessageEvent {
    const { tenant_key: envelopeTenantKey, message, sender } = parseRawMessageEnvelope(raw, 'event');
    const parsedText =
        message.message_type === 'text' ? extractTextContent(message.content) : undefined;
    const mappedSender = buildSenderFromIds(sender?.sender_id, {
        senderType: sender?.sender_type,
        tenantKey: sender?.tenant_key,
    });
    const mappedMentions = buildMessageMentions(message.mentions);
    const rootId = message.root_id?.trim();
    const parentId = message.parent_id?.trim();
    const threadId = message.thread_id?.trim();
    const tenantKey = sender?.tenant_key?.trim() || envelopeTenantKey?.trim();

    const event: MessageEvent = {
        messageId: message.message_id,
        chatId: message.chat_id,
        chatType: message.chat_type,
        messageType: message.message_type,
        content: message.content,
        raw,
    };
    if (rootId) event.rootId = rootId;
    if (parentId) event.parentId = parentId;
    if (threadId) event.threadId = threadId;
    if (parsedText !== undefined) event.text = parsedText;
    if (mappedMentions !== undefined) event.mentions = mappedMentions;
    if (message.create_time !== undefined) event.createTime = message.create_time;
    if (mappedSender !== undefined) event.sender = mappedSender;
    if (tenantKey) event.tenantKey = tenantKey;

    return event;
}

/**
 * Validates and normalizes an inbound Feishu `card.action.trigger` payload.
 */
export function parseCardActionEvent(raw: unknown): CardActionEvent {
    const parsed = parseRawCardActionTrigger(raw, 'event');
    const messageId = parsed.context?.open_message_id ?? parsed.open_message_id;
    const chatId = parsed.context?.open_chat_id ?? parsed.open_chat_id;
    const openId = parsed.operator?.open_id ?? parsed.open_id;
    const userId = parsed.operator?.user_id ?? parsed.user_id;
    const unionId = parsed.operator?.union_id ?? parsed.union_id;

    const event: CardActionEvent = { raw };
    if (messageId !== undefined) event.messageId = messageId;
    if (chatId !== undefined) event.chatId = chatId;
    if (openId !== undefined) event.openId = openId;
    if (userId !== undefined) event.userId = userId;
    if (unionId !== undefined) event.unionId = unionId;
    if (parsed.tenant_key !== undefined) event.tenantKey = parsed.tenant_key;
    if (parsed.action?.value !== undefined) event.actionValue = parsed.action.value;
    if (parsed.action?.tag !== undefined) event.actionTag = parsed.action.tag;

    return event;
}

/**
 * Validates and normalizes an inbound Feishu `im.chat.member.bot.added_v1` payload.
 */
export function parseBotAddedEvent(raw: unknown): BotAddedEvent {
    const parsed = parseRawBotAddedEnvelope(raw, 'event');
    const operator = buildSenderFromIds(parsed.operator_id, {
        tenantKey: parsed.operator_tenant_key,
    });
    const chatName =
        parsed.name?.trim() ||
        parsed.i18n_names?.zh_cn?.trim() ||
        parsed.i18n_names?.en_us?.trim() ||
        parsed.i18n_names?.ja_jp?.trim();

    const event: BotAddedEvent = {
        chatId: parsed.chat_id,
        raw,
    };
    if (chatName) event.chatName = chatName;
    if (parsed.external !== undefined) event.external = parsed.external;
    if (parsed.tenant_key !== undefined) event.tenantKey = parsed.tenant_key;
    if (parsed.operator_tenant_key !== undefined) {
        event.operatorTenantKey = parsed.operator_tenant_key;
    }
    if (operator !== undefined) event.operator = operator;

    return event;
}

/**
 * Validates and normalizes an inbound Feishu `im.chat.access_event.bot_p2p_chat_entered_v1` payload.
 */
export function parseP2pChatEnteredEvent(raw: unknown): P2pChatEnteredEvent {
    const parsed = parseRawP2pChatEnteredEnvelope(raw, 'event');
    const operator = buildSenderFromIds(parsed.operator_id, {
        tenantKey: parsed.tenant_key,
    });

    const event: P2pChatEnteredEvent = {
        chatId: parsed.chat_id,
        raw,
    };
    if (parsed.tenant_key !== undefined) event.tenantKey = parsed.tenant_key;
    if (operator !== undefined) event.operator = operator;
    if (parsed.last_message_id !== undefined) event.lastMessageId = parsed.last_message_id;
    if (parsed.last_message_create_time !== undefined) {
        event.lastMessageCreateTime = parsed.last_message_create_time;
    }

    return event;
}
