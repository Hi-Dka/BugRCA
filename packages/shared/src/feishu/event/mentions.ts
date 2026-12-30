import { type MessageEvent, type MessageMention } from './types';

/**
 * Represents the result of stripping bot mention placeholders from a message's text content.
 */
export interface StripBotMentionsResult {
    text: string;
    botMentioned: boolean;
    nonBotMentions: MessageMention[];
}

/**
 * Escapes regular expression metacharacters in a string so it can be matched literally.
 *
 * @param value - Raw string to escape for use inside a `RegExp` pattern.
 * @returns The escaped string with regex special characters prefixed by backslashes.
 */
function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether a single character is an ASCII word character (`A-Z`, `a-z`, `0-9`, or `_`).
 *
 * @param ch - Character to inspect, or `undefined` when at a string boundary.
 * @returns `true` if `ch` is defined and matches `[A-Za-z0-9_]`; otherwise `false`.
 */
function isWordLikeChar(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * Resolves the effective bot `open_id` by preferring an explicit override over `event.botOpenId`.
 * Trims surrounding whitespace and treats empty or whitespace-only values as unset.
 *
 * @param event - Message event slice containing the optional `botOpenId` field.
 * @param botOpenId - Optional explicit bot `open_id` override that takes precedence over `event.botOpenId`.
 * @returns The trimmed non-empty bot `open_id`, or `undefined` if neither source provides one.
 */
export function resolveEffectiveBotOpenId(
    event: Pick<MessageEvent, 'botOpenId'>,
    botOpenId?: string,
): string | undefined {
    const trimmed = (botOpenId ?? event.botOpenId)?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Returns true strictly when `event.mentions` explicitly contains the bot's `open_id`.
 */
export function hasBotMention(
    event: Pick<MessageEvent, 'mentions' | 'botOpenId'>,
    botOpenId?: string,
): boolean {
    const effectiveBotOpenId = resolveEffectiveBotOpenId(event, botOpenId);
    if (!effectiveBotOpenId || !event.mentions?.length) {
        return false;
    }
    return event.mentions.some((mention) => mention.openId === effectiveBotOpenId);
}

/**
 * Strips only the bot's `@_user_N` mention placeholders while preserving colleague mentions.
 */
export function stripBotMentions(
    event: Pick<MessageEvent, 'text' | 'mentions' | 'botOpenId'>,
    botOpenId?: string,
): StripBotMentionsResult {
    const effectiveBotOpenId = resolveEffectiveBotOpenId(event, botOpenId);
    const mentions = event.mentions ?? [];
    const botKeySet = new Set<string>();
    const nonBotMentions: MessageMention[] = [];

    for (const mention of mentions) {
        if (effectiveBotOpenId && mention.openId === effectiveBotOpenId) {
            if (mention.key.length > 0) {
                botKeySet.add(mention.key);
            }
        } else {
            nonBotMentions.push(mention);
        }
    }

    const rawText = event.text ?? '';
    const botMentioned =
        effectiveBotOpenId !== undefined &&
        mentions.some((mention) => mention.openId === effectiveBotOpenId);

    if (botKeySet.size === 0 || rawText.length === 0) {
        return {
            text: rawText.trim(),
            botMentioned,
            nonBotMentions,
        };
    }

    // Match longest mention keys first so removing `@_user_1` never corrupts `@_user_10`.
    const uniqueKeys = Array.from(
        new Set(mentions.map((mention) => mention.key).filter((key) => key.length > 0)),
    ).sort((a, b) => b.length - a.length);

    if (uniqueKeys.length === 0) {
        return {
            text: rawText.trim(),
            botMentioned,
            nonBotMentions,
        };
    }

    const pattern = new RegExp(uniqueKeys.map(escapeRegex).join('|'), 'g');
    const stripped = rawText.replace(pattern, (matched, offset: number, full: string) => {
        if (!botKeySet.has(matched)) {
            return matched;
        }
        const prev = offset > 0 ? full[offset - 1] : undefined;
        const next =
            offset + matched.length < full.length ? full[offset + matched.length] : undefined;
        return isWordLikeChar(prev) && isWordLikeChar(next) ? ' ' : '';
    });

    return {
        text: stripped.trim(),
        botMentioned,
        nonBotMentions,
    };
}
