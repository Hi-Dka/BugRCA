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
 * Extracts a concise plain-Markdown digest from a prior session's `report.md` for inclusion
 * in reopened `bug.md` and initial analysis prompts.
 */
export function extractPriorReportSummary(reportMarkdown: string, maxChars = 600): string {
    const body = stripReportFileHeader(reportMarkdown);
    if (body.length === 0) {
        return '';
    }
    const parsed = splitStructuredReportSections(body);
    const summarySection = parsed.sections.find((sec) => SUMMARY_HEADING_REGEX.test(sec.heading));
    const source = summarySection
        ? summarySection.body.trim() || summarySection.rawBlock.trim()
        : body.trim();
    if (source.length <= maxChars) {
        return source;
    }
    return `${sliceSafely(source, maxChars - 3).trimEnd()}...`;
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

interface FenceTracker {
    inFence: boolean;
    fenceLine: string;
    openOffset: number;
}

interface TextRange {
    start: number;
    end: number;
}

const REDUNDANT_SUMMARY_PREFIX_REGEX =
    /^(?:[-*+]\s+)?(?:\*\*)?(?:结论摘要|核心结论|一句话结论|问题结论|问题总结|结论|摘要|总结)\s*[：:]\s*(?:\*\*)?\s*/;

function stripRedundantSummaryPrefix(summaryBody: string): string {
    const trimmed = summaryBody.trim();
    if (!trimmed) {
        return '';
    }
    const cleaned = trimmed.replace(REDUNDANT_SUMMARY_PREFIX_REGEX, '').trimStart();
    if (cleaned.startsWith('**') && !trimmed.startsWith('**')) {
        return cleaned.slice(2).trimStart();
    }
    return cleaned;
}

function collectProtectedInlineRanges(line: string): TextRange[] {
    const ranges: TextRange[] = [];

    // 1. Paired single or multi-backtick code spans.
    let i = 0;
    while (i < line.length) {
        if (line[i] !== '`') {
            i += 1;
            continue;
        }
        let openEnd = i;
        while (openEnd < line.length && line[openEnd] === '`') {
            openEnd += 1;
        }
        const runLen = openEnd - i;
        let scan = openEnd;
        let closeEnd = -1;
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
                closeEnd = runEnd;
                break;
            }
            scan = runEnd;
        }
        if (closeEnd !== -1) {
            ranges.push({ start: i, end: closeEnd });
            i = closeEnd;
        } else {
            i = openEnd;
        }
    }

    const insideExisting = (pos: number): boolean =>
        ranges.some((r) => pos >= r.start && pos < r.end);

    // 2. Markdown inline links `[label](url)` outside backticks.
    const linkRegex = /\[[^\]\n]+\]\([^)\n]+\)/g;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = linkRegex.exec(line)) !== null) {
        const start = linkMatch.index;
        const end = start + linkMatch[0].length;
        if (!insideExisting(start)) {
            ranges.push({ start, end });
        }
    }

    // 3. Paired `**bold**` spans outside backticks.
    let boldScan = 0;
    while (boldScan < line.length - 1) {
        const openIdx = line.indexOf('**', boldScan);
        if (openIdx === -1) {
            break;
        }
        if (insideExisting(openIdx)) {
            boldScan = openIdx + 2;
            continue;
        }
        let closeSearch = openIdx + 2;
        let foundClose = -1;
        while (closeSearch < line.length - 1) {
            const candidate = line.indexOf('**', closeSearch);
            if (candidate === -1) {
                break;
            }
            if (!insideExisting(candidate)) {
                foundClose = candidate + 2;
                break;
            }
            closeSearch = candidate + 2;
        }
        if (foundClose !== -1) {
            ranges.push({ start: openIdx, end: foundClose });
            boldScan = foundClose;
        } else {
            boldScan = openIdx + 2;
        }
    }

    return ranges.sort((a, b) => a.start - b.start);
}

function findEnclosingRange(offset: number, ranges: readonly TextRange[]): TextRange | undefined {
    return ranges.find((r) => r.start < offset && offset < r.end);
}

function findBestSplitIndexInLine(line: string, maxOffset: number): number {
    const boundedLen = sliceSafely(line, maxOffset).length;
    if (boundedLen <= 0) {
        return 0;
    }

    const protectedRanges = collectProtectedInlineRanges(line);
    const minPreferred = Math.floor(boundedLen * 0.4);
    const isSafeSplit = (offset: number): boolean => !findEnclosingRange(offset, protectedRanges);

    for (let i = boundedLen - 1; i >= minPreferred; i--) {
        const ch = line[i];
        const isCjkSentenceEnd = ch === '。' || ch === '！' || ch === '？' || ch === '；';
        const isAsciiSentenceEnd =
            (ch === '.' || ch === '!' || ch === '?') &&
            (i + 1 === line.length || /\s/.test(line[i + 1]!));
        if ((isCjkSentenceEnd || isAsciiSentenceEnd) && isSafeSplit(i + 1)) {
            return i + 1;
        }
    }

    for (let i = boundedLen - 1; i >= minPreferred; i--) {
        const ch = line[i];
        const isSoftPause =
            ch === '，' ||
            ch === '、' ||
            ch === ',' ||
            ch === ';' ||
            ch === ' ';
        if (isSoftPause && isSafeSplit(i + 1)) {
            return i + 1;
        }
    }

    let end = boundedLen;
    const enclosing = findEnclosingRange(end, protectedRanges);
    if (enclosing && enclosing.start > 0) {
        end = enclosing.start;
    } else if (
        end < line.length &&
        /[A-Za-z0-9_]/.test(line[end - 1] ?? '') &&
        /[A-Za-z0-9_]/.test(line[end] ?? '')
    ) {
        for (let i = end - 1; i >= minPreferred; i--) {
            if (/[\s/\\:_-]/.test(line[i]!) && isSafeSplit(i + 1)) {
                end = i + 1;
                break;
            }
        }
    }

    const safe = sliceSafely(line, end).length;
    return safe > 0 ? safe : boundedLen;
}

/**
 * Splits `text` cleanly into a bounded leading preview and its seamless remaining tail
 * without ellipses, duplicate prefixes, broken inline backticks, or torn code fences.
 */
function splitTextIntoLeadAndRemaining(
    text: string,
    maxChars: number,
    maxLines: number,
): { lead: string; remaining: string } {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
        return { lead: '', remaining: '' };
    }

    const lines = trimmed.split('\n');
    if (trimmed.length <= maxChars && lines.length <= maxLines) {
        return { lead: trimmed, remaining: '' };
    }

    let offset = 0;
    let splitOffset = -1;
    let fence: FenceTracker = { inFence: false, fenceLine: '', openOffset: -1 };
    let splitFence: FenceTracker = { ...fence };

    for (let idx = 0; idx < lines.length; idx++) {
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
                const inLineOffset = findBestSplitIndexInLine(
                    line,
                    Math.max(24, remainingBudget),
                );
                splitOffset = lineStart + inLineOffset;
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

    if (splitOffset === -1 || splitOffset >= trimmed.length) {
        return { lead: trimmed, remaining: '' };
    }

    if (splitFence.inFence && splitFence.openOffset > 0) {
        const beforeFence = trimmed.slice(0, splitFence.openOffset).trimEnd();
        if (beforeFence.length >= 24) {
            const remaining = trimmed.slice(splitFence.openOffset).trimStart();
            return { lead: beforeFence, remaining };
        }
    }

    if (splitOffset > 0) {
        const prevCode = trimmed.charCodeAt(splitOffset - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
            splitOffset -= 1;
        }
    }

    let lead = trimmed.slice(0, splitOffset).trimEnd();
    let remaining = trimmed.slice(splitOffset).trimStart();

    if (!remaining) {
        return { lead: trimmed, remaining: '' };
    }

    if (splitFence.inFence && lead.length > 0) {
        lead = `${lead}\n\`\`\``;
        remaining = `${splitFence.fenceLine || '```'}\n${remaining}`;
    }

    return { lead, remaining };
}

const PRE_TOOL_CHINESE_NARRATION_REGEX =
    /^(?:好的|明白|收到|嗯)?[，,。！!]?\s*(?:我(?:先|来|再)|先|让我(?:先|再)?|接下来(?:我|先|再)?|下面(?:我|先|再)?|正在|现在(?:开始|去|来)?)(?:查(?:一?下|看|找)?|检查|看(?:一?下)?|找一?下|排查|检索|搜索|分析|定位|确认|读取|核对|核实|追踪|翻看|比对)/;

const PRE_TOOL_ENGLISH_NARRATION_REGEX =
    /(?:^|[.!?]\s+)(?:i(?:'ll|'m going to| will)\s+(?:start|check|look|inspect|read|search|trace|dig|examine|verify)|let me\s+(?:check|look|inspect|read|search|trace|dig|examine|verify)|now let me|first,?\s+let me|looking at|checking|searching|reading|found the smoking gun)/i;

const CLOSING_REMARK_REGEX =
    /^(?:以上.*?(?:核实完毕|核对完毕|检查完毕|确认完毕|已(?:核实|核对|确认|检查|完成)|如需进一步(?:排查|分析|了解|协助)|请随时(?:告知|联系)|请告知)|已(?:确认|核对|检查|验证|核实)(?:完毕|完成|无误)[。！!]?$|如需进一步(?:排查|分析|了解).*?(?:请告知|请联系|请补充|随时))/;

function hasMarkdownStructure(text: string): boolean {
    return (
        FENCE_LINE_REGEX.test(text) ||
        /^#{1,4}[ \t]+/m.test(text) ||
        /^\s*(?:[-*+]|\d+[.)])\s+/m.test(text)
    );
}

function isToolNarrationSegment(rawSegment: string): boolean {
    const trimmed = rawSegment.trim();
    if (trimmed.length === 0 || trimmed.length > 320 || hasMarkdownStructure(trimmed)) {
        return false;
    }
    if (PRE_TOOL_CHINESE_NARRATION_REGEX.test(trimmed)) {
        return true;
    }
    if (!/[\u4e00-\u9fff]/.test(trimmed) && PRE_TOOL_ENGLISH_NARRATION_REGEX.test(trimmed)) {
        return true;
    }
    return false;
}

function containsStructuredReportStart(segment: string): number {
    const lines = separateGluedHeadings(segment.replace(/\r\n/g, '\n')).split('\n');
    let inFence = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (!inFence && RCA_PREAMBLE_TARGET_HEADING_REGEX.test(line.trim())) {
            return i;
        }
    }
    return -1;
}

function isTrailingClosingRemark(segment: string): boolean {
    const trimmed = segment.trim();
    if (trimmed.length === 0 || trimmed.length > 100 || hasMarkdownStructure(trimmed)) {
        return false;
    }
    return CLOSING_REMARK_REGEX.test(trimmed);
}

/**
 * Extracts the final agent answer when `updates` contain tool calls. Anchors on structured
 * RCA report headings first so trailing `tool_call_update` closing remarks never wipe out an
 * already emitted report, and strips pre-tool narration on free-form follow-up replies while
 * protecting substantial answers from short verification tails.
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
        const segments: string[] = [];
        let current = '';
        let sawTool = false;

        for (const update of updates) {
            if (
                update.sessionUpdate === 'tool_call' ||
                update.sessionUpdate === 'tool_call_update'
            ) {
                sawTool = true;
                if (current.trim().length > 0) {
                    segments.push(current);
                }
                current = '';
            } else if (
                update.sessionUpdate === 'agent_message_chunk' &&
                update.content.type === 'text'
            ) {
                current += update.content.text;
            }
        }
        if (current.trim().length > 0) {
            segments.push(current);
        }

        if (sawTool && segments.length > 0) {
            let reportSegmentIdx = -1;
            let reportStartLine = -1;
            for (let i = 0; i < segments.length; i += 1) {
                const startLine = containsStructuredReportStart(segments[i]!);
                if (startLine >= 0) {
                    reportSegmentIdx = i;
                    reportStartLine = startLine;
                    break;
                }
            }

            if (reportSegmentIdx >= 0) {
                const firstLines = separateGluedHeadings(
                    segments[reportSegmentIdx]!.replace(/\r\n/g, '\n'),
                )
                    .split('\n')
                    .slice(reportStartLine)
                    .join('\n')
                    .trim();
                const tailSegments = segments
                    .slice(reportSegmentIdx + 1)
                    .map((seg) => seg.trim())
                    .filter((seg) => seg.length > 0 && !isToolNarrationSegment(seg));
                while (
                    tailSegments.length > 0 &&
                    isTrailingClosingRemark(tailSegments[tailSegments.length - 1]!)
                ) {
                    tailSegments.pop();
                }
                const combinedReport = [firstLines, ...tailSegments].filter(Boolean).join('\n\n');
                if (combinedReport.trim().length > 0) {
                    return normalizeRcaReportMarkdown(combinedReport) || combinedReport.trim();
                }
            }

            const meaningful = segments
                .map((seg) => seg.trim())
                .filter((seg) => seg.length > 0 && !isToolNarrationSegment(seg));

            if (meaningful.length === 1) {
                const only = meaningful[0]!;
                return normalizeRcaReportMarkdown(only) || only;
            }

            if (meaningful.length >= 2) {
                const prior = meaningful.slice(0, -1).join('\n\n').trim();
                const last = meaningful[meaningful.length - 1]!.trim();
                const priorHasSubstance = hasMarkdownStructure(prior) || prior.length >= 80;
                const lastIsShortTail =
                    !hasMarkdownStructure(last) &&
                    (isTrailingClosingRemark(last) ||
                        (last.length < 60 && prior.length >= last.length * 2));

                if (priorHasSubstance && lastIsShortTail) {
                    return normalizeRcaReportMarkdown(prior) || prior;
                }
                return normalizeRcaReportMarkdown(last) || last;
            }
        }
    }

    return normalizeRcaReportMarkdown(rawFallback) || rawFallback;
}

/**
 * Splits a normalized RCA report for Card JSON 2.0 `collapsible_panel` rendering:
 * - Structured reports with `结论摘要` + detail sections place the concise conclusion summary
 *   in `leadMarkdown` (with optional preamble) and start `detailMarkdown` cleanly at the
 *   evidence/trace/fix sections (`查看详细报告`) without repeating the summary heading.
 * - Short single-section `结论摘要` reports strip the redundant summary heading.
 * - Oversized unstructured replies split cleanly into a leading preview and seamless
 *   `查看剩余内容` continuation without ellipses or duplicated opening text.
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
        const structuredMaxChars = limits.maxStructuredSummaryChars ?? 200;
        const structuredMaxLines = limits.maxStructuredSummaryLines ?? 4;
        const summaryBody = stripRedundantSummaryPrefix(summarySection.body);
        const { lead: boundedSummary, remaining: summaryRemainder } = summaryBody
            ? splitTextIntoLeadAndRemaining(summaryBody, structuredMaxChars, structuredMaxLines)
            : { lead: '', remaining: '' };

        const leadCore = boundedSummary || summaryBody;
        const leadMarkdown = parsed.preamble
            ? leadCore
                ? `${parsed.preamble}\n\n${leadCore}`
                : parsed.preamble
            : leadCore;

        const otherSections = parsed.sections.filter((section) => section !== summarySection);
        const detailBlocks = [
            ...(summaryRemainder ? [summaryRemainder] : []),
            ...otherSections.map((section) => section.rawBlock),
        ];
        const detailMarkdown = detailBlocks.join('\n\n').trim();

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
        const bodyText = stripRedundantSummaryPrefix(summarySection.body);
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

    const { lead: leadPreview, remaining: remainingDetail } = splitTextIntoLeadAndRemaining(
        trimmed,
        limits.maxBriefChars,
        limits.maxBriefLines,
    );
    if (!remainingDetail) {
        return {
            leadMarkdown: trimmed,
            collapsible: false,
            totalChars: trimmed.length,
        };
    }
    return {
        leadMarkdown: leadPreview,
        detailMarkdown: remainingDetail,
        collapsible: true,
        totalChars: trimmed.length,
        panelTitle: `查看剩余内容（约 ${remainingDetail.length} 字）`,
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

/**
 * Formats Markdown for Feishu Card JSON 2.0 `markdown` components:
 * - Keeps clean `#` / `##` / `###` headings and syntax-highlighted fenced code blocks
 * - Converts GFM pipe tables into mobile-friendly bullet lists
 * - Strips horizontal rules (`---`) and unpaired inline backticks on prose lines outside fenced blocks
 */
export function formatMarkdownForFeishuCardV2(markdown: string): string {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const out: string[] = [];
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;

        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            if (inFence && out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            out.push(line.trim());
            if (!inFence && out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            continue;
        }

        if (inFence) {
            out.push(line.trimEnd());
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
                out.push(...bullets.map(sanitizeUnpairedInlineBackticks));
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
            if (out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            const cappedLevel = Math.min(level, 3);
            out.push(`${'#'.repeat(cappedLevel)} ${title}`);
            continue;
        }

        out.push(sanitizeUnpairedInlineBackticks(line));
    }

    if (inFence) {
        out.push('```');
    }

    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
