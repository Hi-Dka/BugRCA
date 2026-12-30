import {
    stripBotMentions,
    type MessageEvent,
    type MessageMention,
} from '@bugrca/shared';

export type GatewayGroupCommand =
    | { kind: 'chat_id' }
    | { kind: 'claim'; token: string }
    | {
          kind: 'member';
          action: 'add' | 'remove' | 'list';
          targetMentions: MessageMention[];
          targetIdentifiers: string[];
      }
    | {
          kind: 'invalid';
          reason:
              | 'missing_claim_token'
              | 'invalid_claim_command'
              | 'invalid_member_command'
              | 'missing_member_target';
      };

/**
 * Escapes special regular-expression metacharacters in a literal string so it can be safely embedded in a `RegExp`.
 *
 * @param value - Raw string to escape.
 * @returns The regex-escaped string.
 */
function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses a stripped `member <add|remove|list>` group command and extracts target mentions and plain-text identifiers.
 * Returns an `'invalid'` command result when the subcommand is missing/unknown, `list` has extra arguments, or `add`/`remove` has no targets.
 *
 * @param strippedText - Message text with bot mentions already stripped.
 * @param nonBotMentions - Non-bot Feishu mentions present in the original message.
 * @returns A parsed `'member'` or `'invalid'` `GatewayGroupCommand`.
 */
function parseMemberCommand(
    strippedText: string,
    nonBotMentions: readonly MessageMention[],
): GatewayGroupCommand {
    const match = /^member(?:\s+([A-Za-z]+)(?:\s+([\s\S]*))?)?$/i.exec(strippedText);
    const rawSubcommand = match?.[1]?.toLowerCase();
    if (!rawSubcommand) {
        return { kind: 'invalid', reason: 'invalid_member_command' };
    }

    if (rawSubcommand === 'list') {
        const extra = (match?.[2] ?? '').trim();
        if (extra.length > 0) {
            return { kind: 'invalid', reason: 'invalid_member_command' };
        }
        return {
            kind: 'member',
            action: 'list',
            targetMentions: [],
            targetIdentifiers: [],
        };
    }

    if (rawSubcommand !== 'add' && rawSubcommand !== 'remove') {
        return { kind: 'invalid', reason: 'invalid_member_command' };
    }

    const rest = (match?.[2] ?? '').trim();
    const targetMentions = nonBotMentions.filter(
        (mention) => mention.key.length > 0 && rest.includes(mention.key),
    );

    let remainder = rest;
    const matchedKeys = targetMentions
        .map((mention) => mention.key)
        .filter((key) => key.length > 0)
        .sort((a, b) => b.length - a.length);
    if (matchedKeys.length > 0) {
        const keyPattern = new RegExp(matchedKeys.map(escapeRegex).join('|'), 'g');
        remainder = remainder.replace(keyPattern, ' ');
    }

    const targetIdentifiers = remainder
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0);

    if (targetMentions.length === 0 && targetIdentifiers.length === 0) {
        return { kind: 'invalid', reason: 'missing_member_target' };
    }

    return {
        kind: 'member',
        action: rawSubcommand,
        targetMentions,
        targetIdentifiers,
    };
}

/**
 * Parses only the 3 gateway-owned group control commands (`id`, `claim`, `member`) from a
 * bot-mentioned group message; all other commands return `undefined` for opaque client forwarding.
 */
export function parseGatewayGroupControlCommand(
    event: Pick<MessageEvent, 'text' | 'mentions' | 'botOpenId'>,
    botOpenId?: string,
): GatewayGroupCommand | undefined {
    const { text: stripped, nonBotMentions } = stripBotMentions(event, botOpenId);
    if (!stripped || stripped.startsWith('/')) {
        return undefined;
    }

    const lower = stripped.toLowerCase();
    if (lower === 'id') {
        return { kind: 'chat_id' };
    }

    if (lower === 'claim' || /^claim\s+/i.test(stripped)) {
        const parts = stripped.split(/\s+/);
        if (parts.length < 2 || !parts[1]) {
            return { kind: 'invalid', reason: 'missing_claim_token' };
        }
        if (parts.length > 2) {
            return { kind: 'invalid', reason: 'invalid_claim_command' };
        }
        return { kind: 'claim', token: parts[1] };
    }

    if (lower === 'member' || /^member\s+/i.test(stripped)) {
        return parseMemberCommand(stripped, nonBotMentions);
    }

    return undefined;
}
