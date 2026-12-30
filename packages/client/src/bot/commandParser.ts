import {
    hasBotMention,
    resolveEffectiveBotOpenId,
    stripBotMentions,
    type MessageEvent,
    type MessageMention,
    type StripBotMentionsResult,
} from '@bugrca/shared';
import { toBugId } from '../zentao';
import { type FeishuBugListFilter, type ParsedFeishuCommand } from './types';

export { hasBotMention, resolveEffectiveBotOpenId, stripBotMentions, type StripBotMentionsResult };

/**
 * Optional parsing context passed to `parseGroupCommand`, supplying a quote-reply bound bug ID and bot open ID.
 */
export interface ParseGroupCommandOptions {
    boundBugId?: ReturnType<typeof toBugId> | undefined;
    botOpenId?: string | undefined;
}

const VALID_LIST_FILTERS = new Set<FeishuBugListFilter>(['active', 'failed', 'closed', 'all']);

/**
 * Escapes special regular-expression metacharacters in `value` so it can be matched literally.
 *
 * @param value - Literal string to escape for use inside a `RegExp`.
 * @returns The escaped string safe to embed in a regular expression pattern.
 */
function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses the trailing text after a bug ID into a bug-scoped action (`analysis`, `force`, `close`, `bug_status`), a follow-up `prompt`, or an `invalid` command when empty.
 *
 * @param bugId - Parsed positive bug identifier.
 * @param restRaw - Raw substring following the bug ID.
 * @param rawText - Original stripped command text preserved on the parsed command.
 * @returns The structured {@link ParsedFeishuCommand} for the bug.
 */
function parseActionOrPrompt(
    bugId: ReturnType<typeof toBugId>,
    restRaw: string,
    rawText: string,
): ParsedFeishuCommand {
    const trimmedRest = restRaw.trim();
    if (trimmedRest.length === 0) {
        return { kind: 'invalid', reason: 'missing_action', bugId, rawText };
    }

    const normalized = trimmedRest.toLowerCase();
    if (normalized === 'analysis' || normalized === 'analyse' || normalized === 'analyze') {
        return { kind: 'analysis', bugId, rawText };
    }
    if (normalized === 'force') {
        return { kind: 'force', bugId, rawText };
    }
    if (normalized === 'close') {
        return { kind: 'close', bugId, rawText };
    }
    if (normalized === 'status') {
        return { kind: 'bug_status', bugId, rawText };
    }

    return {
        kind: 'prompt',
        bugId,
        prompt: trimmedRest,
        rawText,
    };
}

/**
 * Parses a `member` subcommand (`list`, `add`, or `remove`) and extracts mentioned users and literal target identifiers.
 *
 * @param strippedText - Bot-mention-stripped message text starting with `member`.
 * @param nonBotMentions - Non-bot mentions extracted from the inbound message event.
 * @returns A `member` {@link ParsedFeishuCommand}, or an `invalid` command when the subcommand or targets are malformed.
 */
function parseMemberCommand(
    strippedText: string,
    nonBotMentions: readonly MessageMention[],
): ParsedFeishuCommand {
    const match = /^member(?:\s+([A-Za-z]+)(?:\s+([\s\S]*))?)?$/i.exec(strippedText);
    const rawSubcommand = match?.[1]?.toLowerCase();
    if (!rawSubcommand) {
        return { kind: 'invalid', reason: 'invalid_member_command', rawText: strippedText };
    }

    if (rawSubcommand === 'list') {
        const extra = (match?.[2] ?? '').trim();
        if (extra.length > 0) {
            return { kind: 'invalid', reason: 'invalid_member_command', rawText: strippedText };
        }
        return {
            kind: 'member',
            action: 'list',
            targetMentions: [],
            targetIdentifiers: [],
            rawText: strippedText,
        };
    }

    if (rawSubcommand !== 'add' && rawSubcommand !== 'remove') {
        return { kind: 'invalid', reason: 'invalid_member_command', rawText: strippedText };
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
        return { kind: 'invalid', reason: 'missing_member_target', rawText: strippedText };
    }

    return {
        kind: 'member',
        action: rawSubcommand,
        targetMentions,
        targetIdentifiers,
        rawText: strippedText,
    };
}

/**
 * Parses a top-level slash-free `@bot` group message into a structured Feishu command (`help`, `chat_id`, `list`, `claim`, `member`, bug action/prompt, or `invalid`).
 *
 * @param strippedText - Message text with bot mentions removed and trimmed.
 * @param nonBotMentions - Non-bot mentions preserved for commands such as `member add`/`remove`.
 * @returns The parsed {@link ParsedFeishuCommand}.
 */
function parseTopLevelGroupCommand(
    strippedText: string,
    nonBotMentions: readonly MessageMention[],
): ParsedFeishuCommand {
    if (strippedText.length === 0) {
        return { kind: 'help', rawText: '' };
    }

    // Group chat `@bot` commands are strictly slash-free so leading `/` paths never collide.
    if (strippedText.startsWith('/')) {
        return { kind: 'invalid', reason: 'slash_command_disallowed', rawText: strippedText };
    }

    const tokens = strippedText.split(/\s+/);
    const firstToken = tokens[0];
    if (!firstToken) {
        return { kind: 'help', rawText: '' };
    }
    const firstLower = firstToken.toLowerCase();

    if (firstLower === 'help' && tokens.length === 1) {
        return { kind: 'help', rawText: strippedText };
    }

    if (firstLower === 'id' && tokens.length === 1) {
        return { kind: 'chat_id', rawText: strippedText };
    }

    if (firstLower === 'status' || firstLower === 'list') {
        if (tokens.length === 1) {
            return { kind: 'list', rawText: strippedText };
        }
        if (tokens.length === 2) {
            const rawFilter = tokens[1] ?? '';
            const normalizedFilter = rawFilter.toLowerCase() as FeishuBugListFilter;
            if (VALID_LIST_FILTERS.has(normalizedFilter)) {
                return {
                    kind: 'list',
                    filter: normalizedFilter,
                    rawText: strippedText,
                };
            }
            return {
                kind: 'invalid',
                reason: 'invalid_list_filter',
                invalidFilter: rawFilter,
                rawText: strippedText,
            };
        }
        return { kind: 'invalid', reason: 'unknown_command', rawText: strippedText };
    }

    if (firstLower === 'claim') {
        if (tokens.length === 1) {
            return { kind: 'invalid', reason: 'missing_claim_token', rawText: strippedText };
        }
        const token = tokens[1];
        if (tokens.length === 2 && token) {
            return { kind: 'claim', token, rawText: strippedText };
        }
        return { kind: 'invalid', reason: 'invalid_claim_command', rawText: strippedText };
    }

    if (firstLower === 'member') {
        return parseMemberCommand(strippedText, nonBotMentions);
    }

    const bugMatch = /^([0-9]+)(?:\s+([\s\S]*))?$/.exec(strippedText);
    if (bugMatch) {
        const rawNumber = Number(bugMatch[1]);
        if (!Number.isSafeInteger(rawNumber) || rawNumber <= 0) {
            return { kind: 'invalid', reason: 'invalid_bug_id', rawText: strippedText };
        }
        const bugId = toBugId(rawNumber, 'bugId');
        return parseActionOrPrompt(bugId, bugMatch[2] ?? '', strippedText);
    }

    return { kind: 'invalid', reason: 'unknown_command', rawText: strippedText };
}

/**
 * Parses a quote-reply message bound to `boundBugId` into `analysis`, `force`, `close`, a follow-up `prompt`, or an `invalid` empty command.
 *
 * @param strippedText - Message text with any bot mentions removed.
 * @param boundBugId - Bug identifier resolved from the quoted card or thread binding.
 * @returns The parsed {@link ParsedFeishuCommand} scoped to `boundBugId`.
 */
function parseBoundReplyCommand(
    strippedText: string,
    boundBugId: ReturnType<typeof toBugId>,
): ParsedFeishuCommand {
    if (strippedText.length === 0) {
        return { kind: 'invalid', reason: 'empty', bugId: boundBugId };
    }

    const normalized = strippedText.toLowerCase();
    if (normalized === 'analysis' || normalized === 'analyse' || normalized === 'analyze') {
        return { kind: 'analysis', bugId: boundBugId, rawText: strippedText };
    }
    if (normalized === 'force') {
        return { kind: 'force', bugId: boundBugId, rawText: strippedText };
    }
    if (normalized === 'close') {
        return { kind: 'close', bugId: boundBugId, rawText: strippedText };
    }

    // All other text (including paths such as `/var/log/app.log` or numeric codes) routes as follow-up.
    return {
        kind: 'prompt',
        bugId: boundBugId,
        prompt: strippedText,
        rawText: strippedText,
    };
}

/**
 * Parse a Feishu group chat message into a structured BugRCA / gateway group command.
 *
 * Enforces strict group chat addressing:
 * - Non-group messages return `{ kind: 'ignored', reason: 'non_group' }`.
 * - Top-level group messages (`boundBugId === undefined`) require an explicit bot mention (`openId` equality).
 * - Group command grammar is strictly slash-free (`@bot claim`, `@bot status`, `@bot list`, `@bot help`,
 *   `@bot id`, `@bot member <add|remove|list>`, `@bot <bugId> <action|question>`).
 * - Bound quote-replies accept plain follow-up prompts (including `/path/...`) and bare `analysis|force|close`.
 */
export function parseGroupCommand(
    event: MessageEvent,
    options?: ParseGroupCommandOptions,
): ParsedFeishuCommand {
    if (event.chatType !== 'group') {
        return { kind: 'ignored', reason: 'non_group' };
    }

    const stripped = stripBotMentions(event, options?.botOpenId);
    const boundBugId = options?.boundBugId;

    if (boundBugId === undefined) {
        if (!stripped.botMentioned) {
            return { kind: 'ignored', reason: 'not_addressed' };
        }
        if (event.messageType !== 'text') {
            return { kind: 'invalid', reason: 'non_text' };
        }
        return parseTopLevelGroupCommand(stripped.text, stripped.nonBotMentions);
    }

    if (event.messageType !== 'text') {
        return { kind: 'invalid', reason: 'non_text' };
    }

    if (stripped.botMentioned) {
        if (stripped.text.length === 0) {
            return { kind: 'help', rawText: '' };
        }
        const topLevel = parseTopLevelGroupCommand(stripped.text, stripped.nonBotMentions);
        if (
            topLevel.kind !== 'invalid' ||
            (topLevel.reason !== 'unknown_command' && topLevel.reason !== 'slash_command_disallowed')
        ) {
            return topLevel;
        }
    }

    return parseBoundReplyCommand(stripped.text, boundBugId);
}
