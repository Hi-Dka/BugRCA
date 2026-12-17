import { type CardBuilder, type CardButtonType, type CardColorTheme } from '../../notification';
import { type BugId } from '../../zentao';
import {
    extractCollapsedReportPreview,
    formatMarkdownForFeishuCard,
    normalizeRcaReportMarkdown,
} from '../reportFormat';
import { type BugSessionStatus, type SessionTriggerSource } from '../types/SessionTypes';
import { type FeishuBugListFilter, type ParsedFeishuCommand } from './types';

export { formatMarkdownForFeishuCard, normalizeRcaReportMarkdown };

export const DEFAULT_MAX_CARD_MARKDOWN_LENGTH = 12_000;
export const REPORT_COLLAPSE_MIN_CHARS = 380;
export const REPORT_COLLAPSE_MIN_LINES = 8;
const BRIEF_REPORT_MAX_CHARS = 320;
const BRIEF_REPORT_MAX_LINES = 6;
const STRUCTURED_SUMMARY_MAX_CHARS = 160;
const STRUCTURED_SUMMARY_MAX_LINES = 4;

export interface BugCardField {
    label: string;
    value: string;
    isShort?: boolean | undefined;
}

export interface BugCardButton {
    text: string;
    type?: CardButtonType | undefined;
    value: Record<string, unknown>;
}

export interface BugCardOptions {
    bugId: BugId | number;
    color: CardColorTheme;
    markdown: string;
    bugTitle?: string | undefined;
    bugUrl?: string | undefined;
    fields?: readonly BugCardField[] | undefined;
    bugLogDir?: string | undefined;
    maxMarkdownLength?: number | undefined;
    footerNote?: string | undefined;
    buttons?: readonly BugCardButton[] | undefined;
}

export interface TruncatedTextResult {
    text: string;
    truncated: boolean;
}

/**
 * Formats the default ZenTao web URL (`<baseUrl>/bug-view-<bugId>.html`) for a bug.
 */
export function buildZenTaoBugUrl(baseUrl: string | undefined, bugId: BugId | number): string | undefined {
    const normalized = baseUrl?.trim().replace(/\/+$/, '');
    if (!normalized) {
        return undefined;
    }
    return `${normalized}/bug-view-${bugId}.html`;
}

function stripPlainBackticks(text: string): string {
    return text.replace(/`+/g, '');
}

function escapeMarkdownLinkLabel(text: string): string {
    return stripPlainBackticks(text)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
        .trim();
}

function sliceWithoutBrokenSurrogate(text: string, maxUnits: number): string {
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

/**
 * Truncates long Markdown bodies safely within `maxLength` and appends a `BugLog` hint when shortened.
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
            text: sliceWithoutBrokenSurrogate(text, normalizedLimit),
            truncated: true,
        };
    }

    const headBudget = normalizedLimit - suffix.length;
    let head = sliceWithoutBrokenSurrogate(text, headBudget);
    const lastNewline = head.lastIndexOf('\n');
    if (lastNewline >= Math.floor(headBudget * 0.7)) {
        head = head.slice(0, lastNewline);
    }
    head = head.trimEnd();
    return {
        text: `${head}${suffix}`,
        truncated: true,
    };
}

/**
 * Builds a standardized Markdown card titled `Bug #<bugId>` using {@link CardBuilder},
 * rendering a clickable ZenTao title link at the top of the card body when `bugUrl` is available.
 */
export function buildBugCard(
    createCard: () => CardBuilder,
    options: BugCardOptions,
): CardBuilder {
    const card = createCard().setTitle(`Bug #${options.bugId}`, options.color);
    const trimmedTitle = options.bugTitle?.trim();
    const trimmedUrl = options.bugUrl?.trim();
    let hasTopSection = false;

    if (trimmedTitle && trimmedUrl) {
        card.addMarkdown(`**[${escapeMarkdownLinkLabel(trimmedTitle)}](${trimmedUrl})**`);
        hasTopSection = true;
    } else if (trimmedUrl) {
        card.addMarkdown(`**[点击查看禅道 Bug #${options.bugId}](${trimmedUrl})**`);
        hasTopSection = true;
    } else if (trimmedTitle) {
        card.addMarkdown(`**${trimmedTitle}**`);
        hasTopSection = true;
    }

    if (options.fields && options.fields.length > 0) {
        card.addFields(
            options.fields.map((field) => ({
                label: field.label,
                value: field.value,
                ...(field.isShort !== undefined && { isShort: field.isShort }),
            })),
        );
        hasTopSection = true;
    }

    if (hasTopSection) {
        card.addDivider();
    }

    const { text } = truncateCardMarkdown(
        options.markdown,
        options.maxMarkdownLength ?? DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
        options.bugLogDir,
    );
    card.addMarkdown(text);

    if (options.footerNote && options.footerNote.trim().length > 0) {
        card.addDivider();
        card.addNote(options.footerNote.trim());
    }

    if (options.buttons && options.buttons.length > 0) {
        for (const button of options.buttons) {
            card.addButton(button.text, {
                ...(button.type !== undefined && { type: button.type }),
                value: button.value,
            });
        }
    }

    return card;
}

/**
 * Generates a concise preview for oversized RCA reports so cards can default to collapsed mode
 * and expand on demand via an interactive button.
 */
export function buildBriefReportSummary(text: string): {
    summary: string;
    collapsible: boolean;
} {
    const normalized = normalizeRcaReportMarkdown(text) || text.trim();
    const { previewMarkdown, collapsible, totalChars } = extractCollapsedReportPreview(
        normalized,
        {
            minCollapseChars: REPORT_COLLAPSE_MIN_CHARS,
            minCollapseLines: REPORT_COLLAPSE_MIN_LINES,
            maxBriefChars: BRIEF_REPORT_MAX_CHARS,
            maxBriefLines: BRIEF_REPORT_MAX_LINES,
            maxStructuredSummaryChars: STRUCTURED_SUMMARY_MAX_CHARS,
            maxStructuredSummaryLines: STRUCTURED_SUMMARY_MAX_LINES,
        },
    );
    const formattedPreview = formatMarkdownForFeishuCard(previewMarkdown);
    if (!collapsible) {
        return {
            summary: formattedPreview || formatMarkdownForFeishuCard(text) || text.replace(/`+/g, ''),
            collapsible: false,
        };
    }

    const head =
        formattedPreview ||
        formatMarkdownForFeishuCard(previewMarkdown.trimEnd()) ||
        previewMarkdown.trimEnd().replace(/`+/g, '');
    return {
        summary: `${head}\n\n（完整报告共 ${totalChars} 字，点击下方按钮展开查看）`,
        collapsible: true,
    };
}

/**
 * Builds a usage-guidance Markdown card for malformed or unprefixed Feishu messages.
 */
export function buildFormatErrorCard(
    createCard: () => CardBuilder,
    invalid: Extract<ParsedFeishuCommand, { kind: 'invalid' }>,
    bugUrl?: string,
): CardBuilder {
    if (invalid.reason === 'missing_action' && invalid.bugId !== undefined) {
        return buildBugCard(createCard, {
            bugId: invalid.bugId,
            color: 'orange',
            ...(bugUrl !== undefined && { bugUrl }),
            markdown: [
                '请在 Bug 编号后补充操作指令或对话内容：',
                `- /${invalid.bugId} status：查看该 Bug 实时状态与目录信息`,
                `- /${invalid.bugId} analysis：检查状态并开始分析`,
                `- /${invalid.bugId} force：强制开启或锁定会话`,
                `- /${invalid.bugId} close：强制中断并关闭会话`,
                `- /${invalid.bugId} <你的问题>：与 Agent 继续对话`,
            ].join('\n'),
        });
    }

    if (invalid.reason === 'invalid_list_filter') {
        const badToken = invalid.invalidFilter ? stripPlainBackticks(invalid.invalidFilter) : '';
        return createCard()
            .setTitle('指令参数错误', 'orange')
            .addMarkdown(
                [
                    badToken
                        ? `不支持的列表筛选参数：${badToken}`
                        : '不支持的列表筛选参数。',
                    '',
                    '可用查询示例：',
                    '- /status 或 /list：查看禅道指派及本地活跃/异常 Bug',
                    '- /list active：仅看分析中或活跃/锁定会话',
                    '- /list failed：仅看分析失败会话',
                    '- /list closed：仅看已关闭或强制关闭会话',
                    '- /list all：查看全部合并记录',
                ].join('\n'),
            );
    }

    const headline =
        invalid.reason === 'non_text'
            ? '当前仅支持文本消息，请发送 /help 查看指令或以 /<bugId> 开头。'
            : invalid.reason === 'invalid_bug_id'
              ? 'Bug 编号必须为正整数，请以 /<bugId> 开头。'
              : '指令格式错误：可发送全局查询指令，或以 /<bugId> 开头操作单条 Bug。';

    return createCard()
        .setTitle('指令格式错误', 'orange')
        .addMarkdown(
            [
                headline,
                '',
                '可用示例：',
                '- /status 或 /list：查看所有 Bug 最新状态',
                '- /help：查看完整指令说明',
                '- /59888 status：查看单条 Bug 详情',
                '- /59888 analysis：检查状态并开始分析',
                '- /59888 force：强制开启或锁定会话',
                '- /59888 close：强制中断并关闭会话',
                '- /59888 这里为什么为空？：与 Agent 对话',
            ].join('\n'),
        );
}

/**
 * Builds the Feishu `/help` card listing all supported global and bug-scoped commands.
 */
export function buildHelpCard(createCard: () => CardBuilder): CardBuilder {
    return createCard()
        .setTitle('BugRCA 指令说明', 'blue')
        .addMarkdown(
            [
                '**▸ 全局查询与帮助**',
                '- /status 或 /list：实时合并禅道指派与本地会话状态',
                '- /list active：筛选分析中 / 活跃 / 锁定中的 Bug',
                '- /list failed：筛选上次分析失败的 Bug',
                '- /list closed：筛选已关闭或强制关闭的历史记录',
                '- /list all：查看全部合并列表',
                '- /help：显示本帮助卡片',
                '',
                '**▸ 单条 Bug 操作与追问**',
                '- /<bugId> status：查看单条 Bug 禅道最新状态与本地进度',
                '- /<bugId> analysis：检查禅道状态并开始分析',
                '- /<bugId> force：强制开启分析或锁定会话不被自动关闭',
                '- /<bugId> close：强制中断任务并关闭会话',
                '- /<bugId> <你的问题>：在已有分析会话中继续向 Agent 追问',
            ].join('\n'),
        );
}

export interface BugStatusCounts {
    pendingTracker: number;
    analyzing: number;
    active: number;
    force: number;
    failed: number;
    closed: number;
    forceClosed: number;
}

export interface BugListEntryView {
    bugId: BugId;
    title: string;
    url?: string | undefined;
    inZenTaoAssigned: boolean;
    zentaoStatus?: string | undefined;
    assignedTo?: string | undefined;
    localStatus?: BugSessionStatus | undefined;
    triggerSource?: SessionTriggerSource | undefined;
    initialStopReason?: string | undefined;
    updatedAt?: string | undefined;
}

export interface BugListSection {
    heading: string;
    entries: readonly BugListEntryView[];
}

export interface BugListCardOptions {
    filter?: FeishuBugListFilter | undefined;
    counts: BugStatusCounts;
    zenTaoTotalCount?: number | undefined;
    zenTaoWarning?: string | undefined;
    sections: readonly BugListSection[];
    maxMarkdownLength?: number | undefined;
}

function formatListEntryLine(entry: BugListEntryView): string {
    const label = entry.url
        ? `[#${entry.bugId} ${escapeMarkdownLinkLabel(entry.title)}](${entry.url})`
        : `#${entry.bugId} ${stripPlainBackticks(entry.title).replace(/[\r\n]+/g, ' ').trim()}`;

    const zentaoLabel = entry.zentaoStatus
        ? `禅道:${stripPlainBackticks(entry.zentaoStatus)}`
        : entry.inZenTaoAssigned
          ? '禅道:指派中'
          : '禅道:未在指派列表';
    const assigneeLabel = entry.assignedTo
        ? `(${stripPlainBackticks(entry.assignedTo)})`
        : '';

    let localLabel = '本地:未启动';
    if (entry.localStatus) {
        const interruptedTag =
            (entry.localStatus === 'active' || entry.localStatus === 'force') &&
            entry.initialStopReason !== undefined &&
            entry.initialStopReason !== 'end_turn'
                ? `(中断:${stripPlainBackticks(entry.initialStopReason)})`
                : '';
        localLabel = `本地:${entry.localStatus}${interruptedTag}`;
    }

    const updatedPart = entry.updatedAt ? ` · ${entry.updatedAt.slice(0, 16).replace('T', ' ')}` : '';
    return `- **${label}** · ${zentaoLabel}${assigneeLabel} · ${localLabel}${updatedPart}`;
}

/**
 * Builds a merged ZenTao + local session list card truncated cleanly at entry boundaries.
 */
export function buildBugListCard(
    createCard: () => CardBuilder,
    options: BugListCardOptions,
): CardBuilder {
    const maxLen =
        Number.isFinite(options.maxMarkdownLength) && (options.maxMarkdownLength ?? 0) > 0
            ? Math.floor(options.maxMarkdownLength!)
            : DEFAULT_MAX_CARD_MARKDOWN_LENGTH;

    const title = options.filter ? `Bug 状态列表（${options.filter}）` : 'Bug 状态列表';
    const color: CardColorTheme = options.zenTaoWarning
        ? 'orange'
        : options.counts.failed > 0
          ? 'orange'
          : 'blue';

    const closedTotal = options.counts.closed + options.counts.forceClosed;
    const trackerTotalLabel =
        options.zenTaoTotalCount !== undefined ? `${options.zenTaoTotalCount} 项` : '不可用';
    const headerLines: string[] = [
        `禅道指派 ${trackerTotalLabel} · 待启动 ${options.counts.pendingTracker} · 分析中 ${options.counts.analyzing} · 活跃 ${options.counts.active} · 锁定 ${options.counts.force} · 失败 ${options.counts.failed} · 已关闭 ${closedTotal}`,
    ];
    if (options.zenTaoWarning) {
        headerLines.push(
            `⚠️ 实时拉取禅道失败（${stripPlainBackticks(options.zenTaoWarning)}），以下仅显示本地会话数据。`,
        );
    }

    const nonEmptySections = options.sections.filter((s) => s.entries.length > 0);
    const totalEntries = nonEmptySections.reduce((sum, s) => sum + s.entries.length, 0);
    if (totalEntries === 0) {
        const emptyBody = [...headerLines, '', '当前没有符合条件的 Bug 记录。'].join('\n');
        return createCard()
            .setTitle(title, color)
            .addMarkdown(stripPlainBackticks(emptyBody))
            .addDivider()
            .addNote('可发送 /<bugId> status 查看单条详情，或发送 /help 查看全部指令');
    }

    const headerText = `${headerLines.join('\n')}\n\n`;
    const reserveSuffix = `\n\n已省略其余 ${totalEntries} 项，可发送 /list active、/list failed 或 /list closed 缩小范围。`;
    const bodyBudget = Math.max(headerText.length + 120, maxLen - reserveSuffix.length);

    const renderedParts: string[] = [headerText.trimEnd()];
    let renderedLength = renderedParts[0]!.length;
    let renderedCount = 0;
    let truncated = false;

    for (const section of nonEmptySections) {
        const sectionHeader = `\n\n**▸ ${stripPlainBackticks(section.heading)}**`;
        const entryLines = section.entries.map(formatListEntryLine);

        const firstLineLen = sectionHeader.length + 1 + entryLines[0]!.length;
        if (renderedLength + firstLineLen > bodyBudget && renderedCount > 0) {
            truncated = true;
            break;
        }

        renderedParts.push(sectionHeader);
        renderedLength += sectionHeader.length;

        for (const entryLine of entryLines) {
            const candidate = `\n${entryLine}`;
            if (renderedLength + candidate.length > bodyBudget && renderedCount > 0) {
                truncated = true;
                break;
            }
            renderedParts.push(candidate);
            renderedLength += candidate.length;
            renderedCount += 1;
        }

        if (truncated) {
            break;
        }
    }

    if (truncated) {
        const omittedCount = Math.max(1, totalEntries - renderedCount);
        renderedParts.push(
            `\n\n已省略其余 ${omittedCount} 项，可发送 /list active、/list failed 或 /list closed 缩小范围。`,
        );
    }

    const finalMarkdown = stripPlainBackticks(renderedParts.join(''));
    return createCard()
        .setTitle(title, color)
        .addMarkdown(finalMarkdown)
        .addDivider()
        .addNote('发送 /<bugId> status 查看详情 · /list all 查看全部 · /help 查看指令');
}

export interface SingleBugStatusCardOptions {
    bugId: BugId | number;
    color: CardColorTheme;
    bugTitle?: string | undefined;
    bugUrl?: string | undefined;
    zentaoWarning?: string | undefined;
    fields?: readonly BugCardField[] | undefined;
    detailLines: readonly string[];
    footerNote?: string | undefined;
}

/**
 * Builds the `/<bugId> status` card displaying merged live ZenTao and local session metadata.
 */
export function buildSingleBugStatusCard(
    createCard: () => CardBuilder,
    options: SingleBugStatusCardOptions,
): CardBuilder {
    const lines: string[] = [];
    if (options.zentaoWarning) {
        lines.push(`⚠️ 实时拉取禅道失败（${stripPlainBackticks(options.zentaoWarning)}），以下仅展示本地状态。`, '');
    }
    for (const line of options.detailLines) {
        lines.push(stripPlainBackticks(line));
    }

    return buildBugCard(createCard, {
        bugId: options.bugId,
        color: options.color,
        ...(options.bugTitle !== undefined && { bugTitle: stripPlainBackticks(options.bugTitle) }),
        ...(options.bugUrl !== undefined && { bugUrl: options.bugUrl }),
        ...(options.fields !== undefined && { fields: options.fields }),
        markdown: lines.join('\n'),
        ...(options.footerNote !== undefined && { footerNote: stripPlainBackticks(options.footerNote) }),
    });
}
