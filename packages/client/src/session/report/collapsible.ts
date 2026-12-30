import { sliceUtf16Safe } from '@bugrca/shared';
import { DEFAULT_DETAIL_SEPARATOR } from '../prompts';
import {
    type CollapsiblePanelLimits,
    FENCE_LINE_REGEX,
    type ReportPanelSplitResult,
} from './types';

/**
 * Tracks fenced code block state and opening offset while scanning Markdown lines for a split boundary.
 */
interface FenceTracker {
    inFence: boolean;
    fenceLine: string;
    openOffset: number;
}

/**
 * Splits Markdown text into lead and detail sections at the first standalone occurrence of `separator` outside fenced code blocks.
 *
 * @param text - Normalized Markdown text to scan.
 * @param separator - Explicit marker line used as the split boundary.
 * @returns An object with trimmed `lead` and `detail` strings, or `undefined` if `separator` is blank or not found outside code fences.
 */
function splitByExplicitSeparator(
    text: string,
    separator: string,
): { lead: string; detail: string } | undefined {
    const marker = separator.trim();
    if (marker.length === 0) {
        return undefined;
    }

    const lines = text.split('\n');
    let inFence = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (!inFence && line.trim() === marker) {
            const lead = lines.slice(0, i).join('\n').trim();
            const detail = lines.slice(i + 1).join('\n').trim();
            return { lead, detail };
        }
    }
    return undefined;
}

/**
 * Splits Markdown text into a brief lead and remaining detail section according to character and line budgets.
 * Preserves UTF-16 surrogate pairs and avoids leaving unclosed Markdown code fences by backing up before a fence or closing and reopening the fence across the split.
 *
 * @param text - Normalized Markdown text to split.
 * @param maxChars - Maximum character budget for the lead section.
 * @param maxLines - Maximum line count budget for the lead section.
 * @returns An object with `lead` and `remaining` strings (`remaining` is `''` if the text fits within the budgets).
 */
function splitByBudget(
    text: string,
    maxChars: number,
    maxLines: number,
): { lead: string; remaining: string } {
    const lines = text.split('\n');
    if (text.length <= maxChars && lines.length <= maxLines) {
        return { lead: text, remaining: '' };
    }

    let offset = 0;
    let splitOffset = -1;
    let fence: FenceTracker = { inFence: false, fenceLine: '', openOffset: -1 };
    let splitFence: FenceTracker = { ...fence };

    for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx]!;
        const lineStart = offset;
        const lineEnd = lineStart + line.length;

        if (idx >= maxLines) {
            splitOffset = lineStart;
            splitFence = { ...fence };
            break;
        }

        if (lineEnd > maxChars) {
            const remainingBudget = maxChars - lineStart;
            if (idx === 0 || (remainingBudget >= 40 && line.trim().length > 0)) {
                const safePrefix = sliceUtf16Safe(line, Math.max(24, remainingBudget));
                splitOffset = lineStart + safePrefix.length;
            } else {
                splitOffset = lineStart;
            }
            splitFence = { ...fence };
            break;
        }

        if (FENCE_LINE_REGEX.test(line)) {
            fence = fence.inFence
                ? { inFence: false, fenceLine: '', openOffset: -1 }
                : { inFence: true, fenceLine: line.trim(), openOffset: lineStart };
        }

        offset = lineEnd + 1;
    }

    if (splitOffset === -1 || splitOffset >= text.length) {
        return { lead: text, remaining: '' };
    }

    if (splitFence.inFence && splitFence.openOffset > 0) {
        const beforeFence = text.slice(0, splitFence.openOffset).trimEnd();
        if (beforeFence.length >= 24) {
            return {
                lead: beforeFence,
                remaining: text.slice(splitFence.openOffset).trimStart(),
            };
        }
    }

    if (splitOffset > 0) {
        const prevCode = text.charCodeAt(splitOffset - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
            splitOffset -= 1;
        }
    }

    let lead = text.slice(0, splitOffset).trimEnd();
    let remaining = text.slice(splitOffset).trimStart();

    if (!remaining) {
        return { lead: text, remaining: '' };
    }

    if (splitFence.inFence && lead.length > 0) {
        lead = `${lead}\n\`\`\``;
        remaining = `${splitFence.fenceLine || '```'}\n${remaining}`;
    }

    return { lead, remaining };
}

/**
 * Deterministically splits a report or reply for Feishu Card JSON 2.0 `collapsible_panel`:
 * 1. If the explicit `detailSeparator` marker (default `<!-- detail -->`) appears outside fenced
 *    code blocks, splits strictly at that marker.
 * 2. Otherwise falls back to plain character/line thresholds with UTF-16 and fence safety.
 */
export function splitReportForCollapsiblePanel(
    rawText: string,
    limits: CollapsiblePanelLimits,
): ReportPanelSplitResult {
    const trimmed = rawText.replace(/\r\n/g, '\n').trim();
    const separator = limits.detailSeparator ?? DEFAULT_DETAIL_SEPARATOR;
    const explicit = splitByExplicitSeparator(trimmed, separator);

    if (explicit) {
        if (explicit.lead.length > 0 && explicit.detail.length > 0) {
            return {
                leadMarkdown: explicit.lead,
                detailMarkdown: explicit.detail,
                collapsible: true,
                totalChars: explicit.lead.length + explicit.detail.length,
                panelTitle: `查看详细报告（约 ${explicit.detail.length} 字）`,
            };
        }
        const singleBody = explicit.lead || explicit.detail;
        return {
            leadMarkdown: singleBody,
            collapsible: false,
            totalChars: singleBody.length,
        };
    }

    const lines = trimmed.length > 0 ? trimmed.split('\n') : [];
    if (trimmed.length <= limits.minCollapseChars && lines.length <= limits.minCollapseLines) {
        return {
            leadMarkdown: trimmed,
            collapsible: false,
            totalChars: trimmed.length,
        };
    }

    const { lead, remaining } = splitByBudget(trimmed, limits.maxBriefChars, limits.maxBriefLines);
    if (!remaining) {
        return {
            leadMarkdown: trimmed,
            collapsible: false,
            totalChars: trimmed.length,
        };
    }
    return {
        leadMarkdown: lead,
        detailMarkdown: remaining,
        collapsible: true,
        totalChars: trimmed.length,
        panelTitle: `查看剩余内容（约 ${remaining.length} 字）`,
    };
}
