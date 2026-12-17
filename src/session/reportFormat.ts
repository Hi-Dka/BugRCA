import { type SessionUpdate } from '../agent';

const FENCE_LINE_REGEX = /^\s*```/;
const ATX_HEADING_LINE_REGEX = /^(#{1,4})[ \t]+(.+?)\s*$/;
const SUMMARY_HEADING_REGEX =
    /^(?:结论摘要|核心结论|一句话结论|核心根因|问题结论|根因结论|问题归因|根因分析|结论|Summary|Executive Summary|Root Cause|Conclusion)(?:[\s:：\-（(].*)?$/i;
const RCA_PREAMBLE_TARGET_HEADING_REGEX =
    /^#{1,3}[ \t]+(?:结论摘要|核心结论|一句话结论|核心根因|问题结论|根因结论|问题归因|根因分析|结论|Summary|Executive Summary|Root Cause|Conclusion)(?:[\s:：\-（(].*)?$/i;
const TABLE_SEPARATOR_REGEX = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/;
const HORIZONTAL_RULE_REGEX = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

export interface StructuredReportSection {
    level: number;
    heading: string;
    body: string;
    rawBlock: string;
}

export interface ParsedStructuredReport {
    preamble: string;
    sections: StructuredReportSection[];
}

export interface CollapsedPreviewResult {
    previewMarkdown: string;
    collapsible: boolean;
    totalChars: number;
}

export interface ReportPanelSplitResult {
    leadMarkdown: string;
    detailMarkdown?: string | undefined;
    collapsible: boolean;
    totalChars: number;
    panelTitle?: string | undefined;
}

function sliceSafely(text: string, maxUnits: number): string {
    if (maxUnits <= 0) {
        return '';
    }
    if (text.length <= maxUnits) {
        return text;
    }
    let end = maxUnits;
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
    }
    return text.slice(0, end);
}

function hasEvenBackticks(text: string): boolean {
    let count = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '`') {
            count += 1;
        }
    }
    return count % 2 === 0;
}

function splitGluedHeadingsOnLine(line: string): string {
    // Handle headings immediately following sentence punctuation (e.g. `summary.## 结论摘要`)
    // or glued directly after non-whitespace characters (`bug.md## 结论摘要`) outside inline code.
    const patterns = [
        /([.!?。！？：:）)〕\]"”'’])\s*(#{1,3}[ \t]+(?=\S))/g,
        /([^\s#\n`\\])(#{2,3}[ \t]+(?=\S))/g,
    ];

    let current = line;
    for (const pattern of patterns) {
        let next = '';
        let lastIndex = 0;
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(current)) !== null) {
            const prefix = current.slice(0, match.index + (match[1]?.length ?? 0));
            if (!hasEvenBackticks(prefix)) {
                continue;
            }
            next += current.slice(lastIndex, match.index);
            next += `${match[1] ?? ''}\n\n${match[2] ?? ''}`;
            lastIndex = match.index + match[0].length;
        }
        if (lastIndex > 0) {
            current = next + current.slice(lastIndex);
        }
    }
    return current;
}

function separateGluedHeadings(text: string): string {
    const lines = text.split('\n');
    const out: string[] = [];
    let inFence = false;

    for (const line of lines) {
        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            out.push(line);
            continue;
        }
        if (inFence) {
            out.push(line);
            continue;
        }
        out.push(splitGluedHeadingsOnLine(line));
    }

    return out.join('\n');
}

function isConversationalFillerOnly(lines: readonly string[]): boolean {
    const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
    if (nonEmpty.length === 0 || nonEmpty.length > 8) {
        return false;
    }
    const joined = nonEmpty.join(' ');
    if (joined.length > 2000) {
        return false;
    }
    for (const line of nonEmpty) {
        if (/^(?:#|[-*+>]\s|\d+[.)]\s|Bug\s*#\d+)/i.test(line)) {
            return false;
        }
        if (line.includes('已完成分析')) {
            return false;
        }
    }
    return true;
}

function stripLeadingAgentChatter(text: string): string {
    const lines = text.split('\n');
    let inFence = false;
    let firstHeadingIdx = -1;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (!inFence && RCA_PREAMBLE_TARGET_HEADING_REGEX.test(line.trim())) {
            firstHeadingIdx = i;
            break;
        }
    }

    if (firstHeadingIdx <= 0) {
        return text;
    }

    const prefix = lines.slice(0, firstHeadingIdx);
    if (!isConversationalFillerOnly(prefix)) {
        return text;
    }

    return lines.slice(firstHeadingIdx).join('\n').trimStart();
}

/**
 * Cleans raw agent RCA output by splitting glued Markdown headings emitted across tool-call
 * chunks and stripping brief conversational preambles (such as `"I'll start by..."`) before
 * the structured report begins.
 */
export function normalizeRcaReportMarkdown(raw: string): string {
    const normalizedNewlines = raw.replace(/\r\n/g, '\n').trim();
    if (normalizedNewlines.length === 0) {
        return '';
    }
    const withSeparatedHeadings = separateGluedHeadings(normalizedNewlines);
    const withoutFiller = stripLeadingAgentChatter(withSeparatedHeadings);
    return withoutFiller.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Strips the auto-generated `# Bug #<id> RCA 分析报告` metadata header when reading `report.md`
 * from disk for Feishu card fallback rendering.
 */
export function stripReportFileHeader(markdown: string): string {
    const lines = markdown.replace(/\r\n/g, '\n').trim().split('\n');
    if (lines.length === 0 || !/^#\s+Bug\s+#\d+\s+RCA\s+分析报告\s*$/.test(lines[0]!.trim())) {
        return normalizeRcaReportMarkdown(markdown);
    }

    let idx = 1;
    while (idx < lines.length) {
        const trimmed = lines[idx]!.trim();
        if (
            trimmed.length === 0 ||
            trimmed === '---' ||
            /^-\s+\*\*(?:标题|生成时间|分析状态|更新时间)：\*\*/.test(trimmed)
        ) {
            idx += 1;
            continue;
        }
        break;
    }

    return normalizeRcaReportMarkdown(lines.slice(idx).join('\n'));
}

/**
 * Splits a normalized Markdown report into an optional preamble and top-level heading sections.
 * Subheadings (such as `### 日志证据` under `## 关键证据`) stay inside their parent section
 * whenever level-1/level-2 headings are present.
 */
export function splitStructuredReportSections(normalizedText: string): ParsedStructuredReport {
    const lines = normalizedText.replace(/\r\n/g, '\n').split('\n');
    let inFence = false;
    let hasLevel1Or2 = false;

    for (const line of lines) {
        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (inFence) {
            continue;
        }
        const match = ATX_HEADING_LINE_REGEX.exec(line.trim());
        if (match && match[1] && match[1].length <= 2) {
            hasLevel1Or2 = true;
            break;
        }
    }

    const maxSectionLevel = hasLevel1Or2 ? 2 : 3;
    const preambleLines: string[] = [];
    const sections: Array<{ level: number; heading: string; lines: string[] }> = [];
    let currentSection: { level: number; heading: string; lines: string[] } | undefined;

    inFence = false;
    for (const line of lines) {
        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
        } else if (!inFence) {
            const match = ATX_HEADING_LINE_REGEX.exec(line.trim());
            if (match && match[1] && match[2] && match[1].length <= maxSectionLevel) {
                if (currentSection) {
                    sections.push(currentSection);
                }
                currentSection = {
                    level: match[1].length,
                    heading: match[2].trim(),
                    lines: [line],
                };
                continue;
            }
        }

        if (currentSection) {
            currentSection.lines.push(line);
        } else {
            preambleLines.push(line);
        }
    }

    if (currentSection) {
        sections.push(currentSection);
    }

    return {
        preamble: preambleLines.join('\n').trim(),
        sections: sections.map((section) => ({
            level: section.level,
            heading: section.heading,
            body: section.lines.slice(1).join('\n').trim(),
            rawBlock: section.lines.join('\n').trim(),
        })),
    };
}

function sliceLineAtSentenceOrBudget(line: string, budget: number): string {
    const bounded = sliceSafely(line, budget);
    const minSentenceOffset = Math.floor(budget * 0.45);
    let lastEnd = -1;
    for (let i = bounded.length - 1; i >= minSentenceOffset; i--) {
        const ch = bounded[i];
        if (ch === '。' || ch === '；' || ch === '!' || ch === '！') {
            lastEnd = i + 1;
            break;
        }
        if (ch === '.' && (i === bounded.length - 1 || bounded[i + 1] === ' ')) {
            lastEnd = i + 1;
            break;
        }
    }
    if (lastEnd > 0) {
        return bounded.slice(0, lastEnd).trimEnd();
    }
    return `${bounded.trimEnd()}...`;
}

function truncateLineBudget(
    text: string,
    maxChars: number,
    maxLines: number,
    appendEllipsisWhenTrimmed: boolean,
): { text: string; wasTrimmed: boolean } {
    const lines = text.split('\n');
    const previewLines: string[] = [];
    let totalChars = 0;
    let wasTrimmed = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (previewLines.length >= maxLines) {
            wasTrimmed = true;
            break;
        }
        const separatorLen = previewLines.length > 0 ? 1 : 0;
        const nextLen = totalChars + separatorLen + line.length;
        if (nextLen > maxChars) {
            const remaining = maxChars - totalChars - separatorLen;
            if (previewLines.length === 0 || (remaining >= 40 && line.trim().length > 0)) {
                const effectiveBudget = Math.max(24, remaining);
                previewLines.push(sliceLineAtSentenceOrBudget(line, effectiveBudget));
            }
            wasTrimmed = true;
            break;
        }
        previewLines.push(line);
        totalChars = nextLen;
    }

    let fenceCount = 0;
    for (const line of previewLines) {
        if (FENCE_LINE_REGEX.test(line)) {
            fenceCount += 1;
        }
    }
    if (fenceCount % 2 === 1) {
        previewLines.push('```');
    }

    let result = previewLines.join('\n').trimEnd();
    if (
        wasTrimmed &&
        appendEllipsisWhenTrimmed &&
        !result.endsWith('...') &&
        !result.endsWith('。') &&
        fenceCount % 2 === 0
    ) {
        result = `${result}\n...`;
    }
    return { text: result, wasTrimmed };
}

/**
 * Extracts the final post-tool-call agent answer when `updates` contain tool calls and a
 * completed final answer follows the last tool execution, stripping pre-tool narration even
 * on unstructured follow-up Q&A replies.
 */
export function extractFinalResponseFromPromptResult(promptResult: {
    text: string;
    stopReason?: string | undefined;
    updates?: readonly SessionUpdate[] | undefined;
}): string {
    const rawFallback = promptResult.text.trim();
    const updates = promptResult.updates;
    const isCompleted = !promptResult.stopReason || promptResult.stopReason === 'end_turn';

    if (isCompleted && updates && updates.length > 0) {
        let sawTool = false;
        let postToolText = '';

        for (const update of updates) {
            if (
                update.sessionUpdate === 'tool_call' ||
                update.sessionUpdate === 'tool_call_update'
            ) {
                sawTool = true;
                postToolText = '';
            } else if (
                update.sessionUpdate === 'agent_message_chunk' &&
                update.content.type === 'text'
            ) {
                postToolText += update.content.text;
            }
        }

        const trimmedPost = postToolText.trim();
        if (
            sawTool &&
            trimmedPost.length > 0 &&
            (trimmedPost.length >= 20 ||
                /^#{1,3}[ \t]+/.test(trimmedPost) ||
                /[\u4e00-\u9fff]/.test(trimmedPost))
        ) {
            return normalizeRcaReportMarkdown(trimmedPost) || trimmedPost;
        }
    }

    return normalizeRcaReportMarkdown(rawFallback) || rawFallback;
}

function extractFirstSummarySentenceText(section: StructuredReportSection): string {
    const bodyLines = section.body
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line.trim().length > 0);
    if (bodyLines.length === 0) {
        return '';
    }

    const firstLine = bodyLines[0]!;
    let sentenceEnd = -1;
    for (let i = 0; i < firstLine.length; i++) {
        const ch = firstLine[i];
        if ((ch === '。' || ch === '！' || ch === '!') && i >= 6) {
            sentenceEnd = i + 1;
            break;
        }
        if (ch === '.' && (i === firstLine.length - 1 || firstLine[i + 1] === ' ') && i >= 10) {
            sentenceEnd = i + 1;
            break;
        }
    }

    return sentenceEnd > 0 ? firstLine.slice(0, sentenceEnd).trimEnd() : firstLine.trimEnd();
}

function extractFirstSummarySentenceBlock(section: StructuredReportSection): string {
    const headingLine = section.rawBlock.split('\n')[0]?.trim() ?? `## ${section.heading}`;
    const firstSentence = extractFirstSummarySentenceText(section);
    if (!firstSentence) {
        return headingLine;
    }
    return `${headingLine}\n${firstSentence}`;
}

/**
 * Splits a normalized RCA report for Card JSON 2.0 `collapsible_panel` rendering:
 * - Structured reports with `结论摘要` + detail sections place only the single concise
 *   conclusion sentence in `leadMarkdown` (with optional preamble) and move remaining
 *   evidence/trace/fix sections into `detailMarkdown`.
 * - Short single-section `结论摘要` reports strip the redundant summary heading.
 * - Oversized unstructured replies keep a bounded lead preview and place the full text
 *   into `detailMarkdown`.
 */
export function splitReportForCollapsiblePanel(
    normalizedText: string,
    limits: {
        minCollapseChars: number;
        minCollapseLines: number;
        maxBriefChars: number;
        maxBriefLines: number;
        maxStructuredSummaryChars?: number | undefined;
        maxStructuredSummaryLines?: number | undefined;
    },
): ReportPanelSplitResult {
    const trimmed = normalizedText.trim();
    const lines = trimmed.length > 0 ? trimmed.split('\n') : [];
    const parsed = splitStructuredReportSections(trimmed);
    const summarySection = parsed.sections.find((section) =>
        SUMMARY_HEADING_REGEX.test(section.heading),
    );

    if (summarySection && parsed.sections.length > 1) {
        const structuredMaxChars = limits.maxStructuredSummaryChars ?? 80;
        const structuredMaxLines = limits.maxStructuredSummaryLines ?? 2;
        const firstSentence = extractFirstSummarySentenceText(summarySection);
        const { text: boundedSummary, wasTrimmed } = firstSentence
            ? truncateLineBudget(firstSentence, structuredMaxChars, structuredMaxLines, true)
            : { text: '', wasTrimmed: false };

        const leadCore = boundedSummary || summarySection.body.trim();
        const leadMarkdown = parsed.preamble
            ? leadCore
                ? `${parsed.preamble}\n\n${leadCore}`
                : parsed.preamble
            : leadCore;

        const nonEmptySummaryLines = summarySection.body
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        const summaryTruncatedOrMultiLine =
            wasTrimmed ||
            nonEmptySummaryLines.length > 1 ||
            (firstSentence.length > 0 &&
                firstSentence.trim() !== summarySection.body.trim());

        const otherSections = parsed.sections.filter((section) => section !== summarySection);
        const detailSections = summaryTruncatedOrMultiLine ? parsed.sections : otherSections;
        const detailMarkdown = detailSections.map((section) => section.rawBlock).join('\n\n').trim();

        if (detailMarkdown.length > 0) {
            return {
                leadMarkdown,
                detailMarkdown,
                collapsible: true,
                totalChars: trimmed.length,
                panelTitle: `查看详细报告（约 ${trimmed.length} 字）`,
            };
        }

        return {
            leadMarkdown,
            collapsible: false,
            totalChars: trimmed.length,
        };
    }

    if (
        parsed.sections.length === 1 &&
        summarySection &&
        trimmed.length <= limits.minCollapseChars &&
        lines.length <= limits.minCollapseLines
    ) {
        const bodyText = summarySection.body.trim();
        const leadMarkdown = parsed.preamble
            ? bodyText
                ? `${parsed.preamble}\n\n${bodyText}`
                : parsed.preamble
            : bodyText || trimmed;
        return {
            leadMarkdown,
            collapsible: false,
            totalChars: trimmed.length,
        };
    }

    if (trimmed.length <= limits.minCollapseChars && lines.length <= limits.minCollapseLines) {
        return {
            leadMarkdown: trimmed,
            collapsible: false,
            totalChars: trimmed.length,
        };
    }

    const { text: leadPreview } = truncateLineBudget(
        trimmed,
        limits.maxBriefChars,
        limits.maxBriefLines,
        true,
    );
    return {
        leadMarkdown: leadPreview,
        detailMarkdown: trimmed,
        collapsible: true,
        totalChars: trimmed.length,
        panelTitle: `查看完整内容（约 ${trimmed.length} 字）`,
    };
}

/**
 * Extracts a concise, conclusion-first preview from a structured RCA report (or falls back to
 * bounded leading lines for unstructured / interrupted output).
 */
export function extractCollapsedReportPreview(
    normalizedText: string,
    limits: {
        minCollapseChars: number;
        minCollapseLines: number;
        maxBriefChars: number;
        maxBriefLines: number;
        maxStructuredSummaryChars?: number | undefined;
        maxStructuredSummaryLines?: number | undefined;
    },
): CollapsedPreviewResult {
    const trimmed = normalizedText.trim();
    const lines = trimmed.length > 0 ? trimmed.split('\n') : [];
    if (trimmed.length <= limits.minCollapseChars && lines.length <= limits.minCollapseLines) {
        return {
            previewMarkdown: normalizedText,
            collapsible: false,
            totalChars: trimmed.length,
        };
    }

    const parsed = splitStructuredReportSections(trimmed);
    const summarySection = parsed.sections.find((section) =>
        SUMMARY_HEADING_REGEX.test(section.heading),
    );

    if (summarySection && parsed.sections.length > 1) {
        const structuredMaxChars = limits.maxStructuredSummaryChars ?? 560;
        const structuredMaxLines = limits.maxStructuredSummaryLines ?? 10;
        const singleSentenceBlock = extractFirstSummarySentenceBlock(summarySection);
        const { text: boundedSummary } = truncateLineBudget(
            singleSentenceBlock,
            structuredMaxChars,
            structuredMaxLines,
            true,
        );
        const previewMarkdown = parsed.preamble
            ? `${parsed.preamble}\n\n${boundedSummary}`
            : boundedSummary;
        return {
            previewMarkdown,
            collapsible: true,
            totalChars: trimmed.length,
        };
    }

    const { text: fallbackPreview } = truncateLineBudget(
        trimmed,
        limits.maxBriefChars,
        limits.maxBriefLines,
        false,
    );
    return {
        previewMarkdown: fallbackPreview,
        collapsible: true,
        totalChars: trimmed.length,
    };
}

function splitTableCells(line: string): string[] {
    let trimmed = line.trim();
    if (trimmed.startsWith('|')) {
        trimmed = trimmed.slice(1);
    }
    if (trimmed.endsWith('|')) {
        trimmed = trimmed.slice(0, -1);
    }
    return trimmed.split('|').map((cell) => cell.trim());
}

function convertTableBlockToBullets(headers: readonly string[], rows: readonly string[][]): string[] {
    const out: string[] = [];
    for (const row of rows) {
        const cells = row.map((cell) => cell.trim());
        const nonEmptyCount = cells.filter((cell) => cell.length > 0).length;
        if (nonEmptyCount === 0) {
            continue;
        }
        if (cells.length === 2 && headers.length >= 2) {
            const label = cells[0] || headers[0] || '项';
            const value = cells[1] ?? '';
            out.push(value ? `- **${label}：** ${value}` : `- **${label}**`);
            continue;
        }
        const segments: string[] = [];
        const len = Math.max(headers.length, cells.length);
        for (let col = 0; col < len; col++) {
            const val = cells[col] ?? '';
            if (!val) {
                continue;
            }
            const header = headers[col] ?? '';
            if (col === 0) {
                segments.push(`**${val}**`);
            } else if (header) {
                segments.push(`**${header}：** ${val}`);
            } else {
                segments.push(val);
            }
        }
        if (segments.length > 0) {
            out.push(`- ${segments.join(' | ')}`);
        }
    }
    return out;
}

/**
 * Preserves valid paired inline code spans on a prose line while removing unpaired stray
 * backticks and normalizing single-line triple-backtick spans (` ```foo``` `) to single backticks.
 */
export function sanitizeUnpairedInlineBackticks(line: string): string {
    if (!line.includes('`')) {
        return line;
    }

    let out = '';
    let i = 0;
    while (i < line.length) {
        if (line[i] !== '`') {
            out += line[i]!;
            i += 1;
            continue;
        }

        let openEnd = i;
        while (openEnd < line.length && line[openEnd] === '`') {
            openEnd += 1;
        }
        const runLen = openEnd - i;

        let closeStart = -1;
        let scan = openEnd;
        while (scan < line.length) {
            if (line[scan] !== '`') {
                scan += 1;
                continue;
            }
            let runEnd = scan;
            while (runEnd < line.length && line[runEnd] === '`') {
                runEnd += 1;
            }
            if (runEnd - scan === runLen) {
                closeStart = scan;
                break;
            }
            scan = runEnd;
        }

        if (closeStart === -1) {
            i = openEnd;
            continue;
        }

        const inner = line.slice(openEnd, closeStart);
        if (runLen >= 3 && !inner.includes('`')) {
            out += `\`${inner}\``;
        } else {
            out += line.slice(i, closeStart + runLen);
        }
        i = closeStart + runLen;
    }

    return out;
}

/**
 * Counts how many fenced code delimiters (` ``` `) appear in `text`.
 */
export function countCodeFenceDelimiters(text: string): number {
    let count = 0;
    for (const line of text.split('\n')) {
        if (FENCE_LINE_REGEX.test(line)) {
            count += 1;
        }
    }
    return count;
}

function stripInlineBackticks(text: string): string {
    return text
        .replace(
            /```([^\n]+?)```|``([^\n]+?)``|`([^`\n]+?)`/g,
            (_match, triple?: string, double?: string, single?: string) =>
                triple ?? double ?? single ?? '',
        )
        .replace(/`+/g, '');
}

function formatMarkdownInternal(
    markdown: string,
    mode: 'card_v1' | 'card_v2',
): string {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const out: string[] = [];
    let inFence = false;
    const sanitizeTableCellLine =
        mode === 'card_v2' ? sanitizeUnpairedInlineBackticks : stripInlineBackticks;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;

        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            if (mode === 'card_v2') {
                if (inFence && out.length > 0 && out[out.length - 1] !== '') {
                    out.push('');
                }
                out.push(line.trim());
                if (!inFence && out.length > 0 && out[out.length - 1] !== '') {
                    out.push('');
                }
            } else if (!inFence && out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            continue;
        }

        if (inFence) {
            const trimmedCode = line.trimEnd();
            if (mode === 'card_v2') {
                out.push(trimmedCode);
            } else {
                out.push(trimmedCode.length > 0 ? `> ${trimmedCode}` : '>');
            }
            continue;
        }

        // Convert GFM tables into readable Feishu bullet lines.
        if (
            line.includes('|') &&
            i + 1 < lines.length &&
            TABLE_SEPARATOR_REGEX.test(lines[i + 1]!.trim())
        ) {
            const headers = splitTableCells(line);
            const tableRows: string[][] = [];
            let rowIdx = i + 2;
            while (rowIdx < lines.length) {
                const candidate = lines[rowIdx]!.trim();
                if (!candidate || !candidate.includes('|')) {
                    break;
                }
                tableRows.push(splitTableCells(candidate));
                rowIdx += 1;
            }
            const bullets = convertTableBlockToBullets(headers, tableRows);
            if (bullets.length > 0) {
                out.push(...bullets.map(sanitizeTableCellLine));
                i = rowIdx - 1;
                continue;
            }
        }

        const trimmed = line.trim();
        if (HORIZONTAL_RULE_REGEX.test(trimmed)) {
            if (out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            continue;
        }

        const headingMatch = ATX_HEADING_LINE_REGEX.exec(trimmed);
        if (headingMatch && headingMatch[1] && headingMatch[2]) {
            const level = headingMatch[1].length;
            const title = stripInlineBackticks(headingMatch[2].replace(/#+$/, '').trim());
            if (mode === 'card_v2') {
                if (out.length > 0 && out[out.length - 1] !== '') {
                    out.push('');
                }
                const cappedLevel = Math.min(level, 3);
                out.push(`${'#'.repeat(cappedLevel)} ${title}`);
            } else if (level <= 2) {
                if (out.length > 0 && out[out.length - 1] !== '') {
                    out.push('');
                }
                out.push(`**▸ ${title}**`);
            } else {
                out.push(`**• ${title}**`);
            }
            continue;
        }

        out.push(
            mode === 'card_v2' ? sanitizeUnpairedInlineBackticks(line) : stripInlineBackticks(line),
        );
    }

    if (mode === 'card_v2' && inFence) {
        out.push('```');
    }

    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Converts standard Markdown into Feishu `lark_md`-friendly card markup:
 * - Transforms `#`/`##` headings into bold section titles (`**▸ ...**`) and `###`/`####` into `**• ...**`
 * - Converts Markdown tables into clean bullet lists (Feishu `lark_md` does not render GFM tables)
 * - Strips fenced code delimiters (` ``` `) and renders code/log blocks as quoted lines (`> ...`)
 * - Strips inline backticks (`` ` `` / ` `` `) because Feishu cards render them literally
 */
export function formatMarkdownForFeishuCard(markdown: string): string {
    return formatMarkdownInternal(markdown, 'card_v1');
}

/**
 * Formats Markdown for Feishu Card JSON 2.0 `markdown` components:
 * - Keeps clean `#` / `##` / `###` headings and syntax-highlighted fenced code blocks
 * - Converts GFM pipe tables into mobile-friendly bullet lists
 * - Strips stray inline backticks on prose lines outside fenced code blocks
 */
export function formatMarkdownForFeishuCardV2(markdown: string): string {
    return formatMarkdownInternal(markdown, 'card_v2');
}
