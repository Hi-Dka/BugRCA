import { type MessageEvent } from '../../notification';
import { ParseError } from '../../utils';
import { type BugId, toBugId } from '../../zentao';
import { type ParsedFeishuCommand } from './types';

const BUG_PREFIX_PATTERN = /^\/(\d+)(?:\s+([\s\S]*))?$/;

const ANALYSIS_ALIASES = new Set(['analysis', 'analyse', 'analyze']);

/**
 * Parses an inbound Feishu `MessageEvent` according to the strict personal-assistant
 * `/<bugId> <command-or-prompt>` protocol. Non-`p2p` messages are ignored.
 */
export function parseFeishuCommand(event: MessageEvent): ParsedFeishuCommand {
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

    const match = BUG_PREFIX_PATTERN.exec(rawText);
    if (!match) {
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
