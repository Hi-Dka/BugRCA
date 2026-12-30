import {
    countCodeFenceDelimiters,
    sanitizeUnpairedInlineBackticks,
} from '@bugrca/shared';
import { sliceUtf16Safe } from '@bugrca/shared';
import { DEFAULT_MAX_CARD_MARKDOWN_LENGTH, type TruncatedTextResult } from './types';

/**
 * Slices a UTF-16-safe prefix of `text` within `budget` characters, preferring to break at a newline when one occurs in the last 30% of the budget.
 *
 * @param text - Source text to truncate.
 * @param budget - Maximum character length for the sliced prefix.
 * @returns The trimmed prefix string fitting within `budget`.
 */
function sliceHeadAtBudget(text: string, budget: number): string {
    let head = sliceUtf16Safe(text, budget);
    const lastNewline = head.lastIndexOf('\n');
    if (lastNewline >= Math.floor(budget * 0.7)) {
        head = head.slice(0, lastNewline);
    }
    return head.trimEnd();
}

/**
 * Truncates long Markdown bodies safely within `maxLength`, closing any unclosed fenced code block
 * or stray inline backtick introduced at the cut boundary before appending the `BugLog` hint.
 */
export function truncateCardMarkdown(
    text: string,
    maxLength: number = DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    bugLogDir?: string,
): TruncatedTextResult {
    const normalizedLimit =
        Number.isFinite(maxLength) && maxLength > 0
            ? Math.floor(maxLength)
            : DEFAULT_MAX_CARD_MARKDOWN_LENGTH;

    if (text.length <= normalizedLimit) {
        return { text, truncated: false };
    }

    const suffix =
        bugLogDir !== undefined && bugLogDir.trim().length > 0
            ? `\n\n...\n\n内容过长已截断，完整内容请查看本地 BugLog 目录：${bugLogDir}`
            : '\n\n...\n\n内容过长已截断，完整内容请查看本地 BugLog 目录。';

    if (normalizedLimit <= suffix.length) {
        return {
            text: sliceUtf16Safe(text, normalizedLimit),
            truncated: true,
        };
    }

    const headBudget = normalizedLimit - suffix.length;
    let head = sliceHeadAtBudget(text, headBudget);
    const fenceClose = '\n```';

    if (countCodeFenceDelimiters(head) % 2 === 1 && headBudget > fenceClose.length) {
        head = sliceHeadAtBudget(text, headBudget - fenceClose.length);
        if (countCodeFenceDelimiters(head) % 2 === 1) {
            head = `${head}${fenceClose}`;
        }
    } else if (countCodeFenceDelimiters(head) % 2 === 0 && head.includes('\n')) {
        const lastNl = head.lastIndexOf('\n');
        const tailLine = head.slice(lastNl + 1);
        head = `${head.slice(0, lastNl + 1)}${sanitizeUnpairedInlineBackticks(tailLine)}`;
    } else if (countCodeFenceDelimiters(head) % 2 === 0) {
        head = sanitizeUnpairedInlineBackticks(head);
    }

    return {
        text: `${head}${suffix}`,
        truncated: true,
    };
}
