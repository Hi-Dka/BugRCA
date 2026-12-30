export type ReceiverTargetType = 'chat_id' | 'open_id' | 'user_id' | 'email' | 'union_id';

/**
 * Represents a typed Feishu message recipient identifier.
 */
export interface ReceiverTarget {
    type: ReceiverTargetType;
    id: string;
}

/**
 * Defines optional fallback recipient identifiers used when no explicit `ReceiverTarget` is provided.
 */
export interface DefaultReceiverConfig {
    defaultUserId?: string | undefined;
    defaultOpenId?: string | undefined;
    defaultChatId?: string | undefined;
}

/**
 * Resolves the fallback Feishu receiver target in priority order:
 * `defaultUserId` (`user_id`) -> `defaultOpenId` (`open_id`) -> `defaultChatId` (`chat_id`).
 */
export function resolveDefaultReceiverTarget(
    config: DefaultReceiverConfig,
): ReceiverTarget | undefined {
    const userId = config.defaultUserId?.trim();
    if (userId) {
        return { type: 'user_id', id: userId };
    }
    const openId = config.defaultOpenId?.trim();
    if (openId) {
        return { type: 'open_id', id: openId };
    }
    const chatId = config.defaultChatId?.trim();
    if (chatId) {
        return { type: 'chat_id', id: chatId };
    }
    return undefined;
}
