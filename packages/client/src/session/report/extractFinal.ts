import { type SessionUpdate } from '../../agent';

/**
 * Extracts the final agent reply purely along ACP `tool_call` / `tool_call_update` event
 * boundaries: returns trimmed `agent_message_chunk` text emitted after the last tool event,
 * falling back to `promptResult.text.trim()` when no text follows the last tool event or no
 * tool events occurred.
 */
export function extractFinalResponseFromPromptResult(promptResult: {
    text: string;
    stopReason?: string | undefined;
    updates?: readonly SessionUpdate[] | undefined;
}): string {
    const rawFallback = promptResult.text.trim();
    const updates = promptResult.updates;

    if (!updates || updates.length === 0) {
        return rawFallback;
    }

    let sawTool = false;
    let afterLastTool = '';

    for (const update of updates) {
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            sawTool = true;
            afterLastTool = '';
        } else if (
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content.type === 'text'
        ) {
            afterLastTool += update.content.text;
        }
    }

    if (sawTool) {
        const trimmed = afterLastTool.trim();
        if (trimmed.length > 0) {
            return trimmed;
        }
    }

    return rawFallback;
}
