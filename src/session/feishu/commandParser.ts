import { type MessageEvent } from '../../notification';
import { ParseError } from '../../utils';
import { type BugId, toBugId } from '../../zentao';
import { type FeishuBugListFilter, type ParsedFeishuCommand } from './types';

const GLOBAL_COMMAND_PATTERN = /^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/;
const BUG_PREFIX_PATTERN = /^\/(\d+)(?:\s+([\s\S]*))?$/;

const ANALYSIS_ALIASES = new Set(['analysis', 'analyse', 'analyze']);
const LIST_FILTERS = new Set<string>(['active', 'failed', 'closed', 'all']);

export interface ParseFeishuCommandOptions {
    boundBugId?: BugId | undefined;
}

function parseBoundReplySlashCommand(
    rawText: string,
    bugId: BugId,
): ParsedFeishuCommand {
    const match = GLOBAL_COMMAND_PATTERN.exec(rawText);
    if (match) {
        const token = match[1]!.toLowerCase();
        const trailing = (match[2] ?? '').trim();
        if (trailing.length === 0) {
            if (ANALYSIS_ALIASES.has(token)) {
                return { kind: 'analysis', bugId, rawText };
            }
            if (token === 'force') {
                return { kind: 'force', bugId, rawText };
            }
            if (token === 'close') {
                return { kind: 'close', bugId, rawText };
            }
        }
    }
    return { kind: 'invalid', reason: 'unknown_reply_command', bugId };
}

/**
 * Parses an inbound Feishu `MessageEvent` into global read-only queries (`/status`, `/list`,
 * `/help`), explicit `/<bugId> <command-or-prompt>` actions, or bound quote-reply follow-ups
 * (where plain text without a leading `/` routes as a follow-up prompt and `/analysis`, `/force`,
 * `/close` act on `options.boundBugId`). Non-`p2p` messages are ignored.
 */
export function parseFeishuCommand(
    event: MessageEvent,
    options?: ParseFeishuCommandOptions,
): ParsedFeishuCommand {
    if (event.chatType !== 'p2p') {
        return { kind: 'ignored', reason: 'non_p2p' };
    }

    if (event.messageType !== 'text') {
        return { kind: 'invalid', reason: 'non_text' };
    }

    const rawText = (event.text ?? '').trim();
    if (rawText.length === 0) {
        return { kind: 'invalid', reason: 'empty' };
    }

    const globalMatch = GLOBAL_COMMAND_PATTERN.exec(rawText);
    if (globalMatch) {
        const command = globalMatch[1]!.toLowerCase();
        const arg = (globalMatch[2] ?? '').trim();
        if (command === 'help' && arg.length === 0) {
            return { kind: 'help', rawText };
        }
        if (command === 'status' || command === 'list') {
            if (arg.length === 0) {
                return { kind: 'list', rawText };
            }
            const normalizedFilter = arg.toLowerCase();
            if (LIST_FILTERS.has(normalizedFilter)) {
                return {
                    kind: 'list',
                    filter: normalizedFilter as FeishuBugListFilter,
                    rawText,
                };
            }
            return {
                kind: 'invalid',
                reason: 'invalid_list_filter',
                invalidFilter: arg,
            };
        }
    }

    const match = BUG_PREFIX_PATTERN.exec(rawText);
    if (!match) {
        if (options?.boundBugId !== undefined) {
            if (!rawText.startsWith('/')) {
                return {
                    kind: 'prompt',
                    bugId: options.boundBugId,
                    prompt: rawText,
                    rawText,
                };
            }
            return parseBoundReplySlashCommand(rawText, options.boundBugId);
        }
        return { kind: 'invalid', reason: 'missing_bug_id' };
    }

    const rawBugId = match[1]!;
    const numericId = Number(rawBugId);
    let bugId: BugId;
    try {
        if (!Number.isSafeInteger(numericId)) {
            return { kind: 'invalid', reason: 'invalid_bug_id' };
        }
        bugId = toBugId(numericId, 'bugId');
    } catch (err) {
        if (err instanceof ParseError) {
            return { kind: 'invalid', reason: 'invalid_bug_id' };
        }
        throw err;
    }

    const remainder = (match[2] ?? '').trim();
    if (remainder.length === 0) {
        return { kind: 'invalid', reason: 'missing_action', bugId };
    }

    const lowerToken = remainder.toLowerCase();
    if (ANALYSIS_ALIASES.has(lowerToken)) {
        return { kind: 'analysis', bugId, rawText };
    }
    if (lowerToken === 'status') {
        return { kind: 'bug_status', bugId, rawText };
    }
    if (lowerToken === 'force') {
        return { kind: 'force', bugId, rawText };
    }
    if (lowerToken === 'close') {
        return { kind: 'close', bugId, rawText };
    }

    return {
        kind: 'prompt',
        bugId,
        prompt: remainder,
        rawText,
    };
}
