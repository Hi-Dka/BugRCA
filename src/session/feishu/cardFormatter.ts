import {
    type CardBuilder,
    type CardButtonType,
    type CardColorTheme,
    type CardHeaderTagColor,
} from '../../notification';
import { type BugId } from '../../zentao';
import {
    countCodeFenceDelimiters,
    formatMarkdownForFeishuCardV2,
    normalizeRcaReportMarkdown,
    sanitizeUnpairedInlineBackticks,
    splitReportForCollapsiblePanel,
} from '../reportFormat';
import { type BugSessionStatus, type SessionTriggerSource } from '../types/SessionTypes';
import { type FeishuBugListFilter, type GroupRole, type ParsedFeishuCommand } from './types';

export {
    formatMarkdownForFeishuCardV2,
    normalizeRcaReportMarkdown,
};

export const DEFAULT_MAX_CARD_MARKDOWN_LENGTH = 12_000;
export const REPORT_COLLAPSE_MIN_CHARS = 380;
export const REPORT_COLLAPSE_MIN_LINES = 8;
const BRIEF_REPORT_MAX_CHARS = 240;
const BRIEF_REPORT_MAX_LINES = 4;
const STRUCTURED_SUMMARY_MAX_CHARS = 200;
const STRUCTURED_SUMMARY_MAX_LINES = 4;
const MAX_BUG_HEADER_TITLE_CHARS = 90;

export interface BugCardField {
    label: string;
    value: string;
    isShort?: boolean | undefined;
}

export interface BugCardHeaderTag {
    text: string;
    color?: CardHeaderTagColor | undefined;
}

export interface BugCardCollapsiblePanel {
    title: string;
    markdown: string;
    expanded?: boolean | undefined;
}

export interface BugCardButton {
    text: string;
    type?: CardButtonType | undefined;
    url?: string | undefined;
    value?: Record<string, unknown> | undefined;
}

export interface BugCardOptions {
    bugId: BugId | number;
    color: CardColorTheme;
    markdown: string;
    bugTitle?: string | undefined;
    bugUrl?: string | undefined;
    headerTags?: readonly BugCardHeaderTag[] | undefined;
    fields?: readonly BugCardField[] | undefined;
    collapsiblePanel?: BugCardCollapsiblePanel | undefined;
    bugLogDir?: string | undefined;
    maxMarkdownLength?: number | undefined;
    footerNote?: string | undefined;
    buttons?: readonly BugCardButton[] | undefined;
}

export interface TruncatedTextResult {
    text: string;
    truncated: boolean;
}

export interface CardReportPresentation {
    leadMarkdown: string;
    collapsible: boolean;
    panelTitle?: string | undefined;
    detailMarkdown?: string | undefined;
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
 * Formats a compact Bug card header title (`#<bugId> <bugTitle>`, or `Bug #<bugId>` when untitled).
 */
export function formatBugCardHeaderTitle(bugId: BugId | number, bugTitle?: string): string {
    const normalizedTitle = bugTitle
        ? stripPlainBackticks(bugTitle).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
        : '';
    if (!normalizedTitle) {
        return `Bug #${bugId}`;
    }
    const prefix = `#${bugId} `;
    const combined = `${prefix}${normalizedTitle}`;
    if (combined.length <= MAX_BUG_HEADER_TITLE_CHARS) {
        return combined;
    }
    const budget = Math.max(prefix.length + 12, MAX_BUG_HEADER_TITLE_CHARS - 3);
    return `${sliceWithoutBrokenSurrogate(combined, budget).trimEnd()}...`;
}

/**
 * Formats an ISO timestamp string or `Date` in local system time (`YYYY-MM-DD HH:mm` by default).
 */
export function formatLocalTimestamp(
    value: string | Date | undefined,
    includeSeconds = false,
): string {
    if (value === undefined) {
        return '';
    }
    const raw = typeof value === 'string' ? value.trim() : '';
    const date = value instanceof Date ? value : new Date(raw);
    if (Number.isNaN(date.getTime())) {
        return raw ? raw.slice(0, includeSeconds ? 19 : 16).replace('T', ' ') : '';
    }
    const pad = (n: number): string => String(n).padStart(2, '0');
    const datePart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const timePart = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return includeSeconds
        ? `${datePart} ${timePart}:${pad(date.getSeconds())}`
        : `${datePart} ${timePart}`;
}

function sliceHeadAtBudget(text: string, budget: number): string {
    let head = sliceWithoutBrokenSurrogate(text, budget);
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
            text: sliceWithoutBrokenSurrogate(text, normalizedLimit),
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

/**
 * Builds a Feishu Card JSON 2.0 Bug card titled `#<bugId> <bugTitle>` (or `Bug #<bugId>` when untitled),
 * wiring `bugUrl` onto the root `card_link` so clicking the header opens ZenTao directly without repeating
 * the title or adding redundant link blocks in the card body.
 */
export function buildBugCard(
    createCard: () => CardBuilder,
    options: BugCardOptions,
): CardBuilder {
    const card = createCard().setTitle(
        formatBugCardHeaderTitle(options.bugId, options.bugTitle),
        options.color,
    );

    if (options.headerTags && options.headerTags.length > 0) {
        for (const tag of options.headerTags) {
            card.addHeaderTag(tag.text, tag.color);
        }
    }

    const trimmedUrl = options.bugUrl?.trim();
    if (trimmedUrl) {
        card.setCardLink(trimmedUrl);
    }

    if (options.fields && options.fields.length > 0) {
        card.addFields(
            options.fields.map((field) => ({
                label: field.label,
                value: field.value,
                ...(field.isShort !== undefined && { isShort: field.isShort }),
            })),
        );
        card.addDivider();
    }

    const maxLength = options.maxMarkdownLength ?? DEFAULT_MAX_CARD_MARKDOWN_LENGTH;
    const { text } = truncateCardMarkdown(options.markdown, maxLength, options.bugLogDir);
    card.addMarkdown(text);

    if (options.collapsiblePanel) {
        const { text: panelText } = truncateCardMarkdown(
            options.collapsiblePanel.markdown,
            maxLength,
            options.bugLogDir,
        );
        card.addCollapsiblePanel({
            title: options.collapsiblePanel.title,
            expanded: options.collapsiblePanel.expanded ?? false,
            markdown: panelText,
        });
    }

    if (options.buttons && options.buttons.length > 0) {
        for (const button of options.buttons) {
            card.addButton(button.text, {
                ...(button.type !== undefined && { type: button.type }),
                ...(button.url !== undefined && { url: button.url }),
                ...(button.value !== undefined && { value: button.value }),
            });
        }
    }

    if (options.footerNote && options.footerNote.trim().length > 0) {
        card.addNote(options.footerNote.trim());
    }

    return card;
}

/**
 * Splits a normalized RCA report into a crisp primary lead sentence plus an optional
 * Card 2.0 `collapsible_panel` detail payload.
 */
export function buildCardReportPresentation(text: string): CardReportPresentation {
    const normalized = normalizeRcaReportMarkdown(text) || text.trim();
    const split = splitReportForCollapsiblePanel(normalized, {
        minCollapseChars: REPORT_COLLAPSE_MIN_CHARS,
        minCollapseLines: REPORT_COLLAPSE_MIN_LINES,
        maxBriefChars: BRIEF_REPORT_MAX_CHARS,
        maxBriefLines: BRIEF_REPORT_MAX_LINES,
        maxStructuredSummaryChars: STRUCTURED_SUMMARY_MAX_CHARS,
        maxStructuredSummaryLines: STRUCTURED_SUMMARY_MAX_LINES,
    });

    const formattedLead =
        formatMarkdownForFeishuCardV2(split.leadMarkdown) ||
        formatMarkdownForFeishuCardV2(text) ||
        split.leadMarkdown;

    if (!split.collapsible || !split.detailMarkdown) {
        return {
            leadMarkdown: formattedLead,
            collapsible: false,
        };
    }

    const formattedDetail =
        formatMarkdownForFeishuCardV2(split.detailMarkdown) ||
        split.detailMarkdown.replace(/`+/g, '');

    return {
        leadMarkdown: formattedLead,
        collapsible: true,
        panelTitle: split.panelTitle ?? `查看详细报告（约 ${split.totalChars} 字）`,
        detailMarkdown: formattedDetail,
    };
}

export interface HelpCardOptions {
    color?: CardColorTheme | undefined;
    notice?: string | undefined;
    role?: GroupRole | undefined;
}

/**
 * Builds the unified Feishu Card JSON 2.0 help card listing supported role-scoped group commands.
 */
export function buildHelpCard(
    createCard: () => CardBuilder,
    options: HelpCardOptions = {},
): CardBuilder {
    const isCollaborator = options.role === 'collaborator';
    const card = createCard()
        .setTitle(
            isCollaborator ? 'BugRCA 群聊指令说明（协作者）' : 'BugRCA 群聊指令说明',
            options.color ?? 'blue',
        )
        .setSubtitle(
            isCollaborator
                ? '可查询 Bug 进度并参与群内追问（只读协作权限）'
                : '支持 Bug 根因分析、会话控制与群协作者授权',
        )
        .addHeaderTag(isCollaborator ? '协作者' : '项目管理员', isCollaborator ? 'blue' : 'green');

    if (options.notice && options.notice.trim().length > 0) {
        card.addMarkdown(stripPlainBackticks(options.notice.trim())).addDivider();
    }

    if (isCollaborator) {
        card.addMarkdown(
            [
                '**单条 Bug 查询与追问**',
                '- **@机器人 bugid status**：查看单条 Bug 禅道最新状态与本地进度',
                '- **@机器人 bugid 你的问题**：对已分析的 Bug 继续追问',
            ].join('\n'),
        )
            .addDivider()
            .addMarkdown(
                [
                    '**群聊列表与帮助**',
                    '- **@机器人 status** 或 **@机器人 list**：合并查看禅道指派与本地会话状态',
                    '- **@机器人 list active / failed / closed / all**：按状态筛选 Bug 列表',
                    '- **@机器人 id**：查看当前群 Chat ID',
                    '- **@机器人 help**：显示本使用指南',
                ].join('\n'),
            )
            .addNote(
                '快捷用法：直接引用回复 Bug 卡片即可追问（协作者角色不支持 analysis / force / close 或 member 管理）。',
            );
    } else {
        card.addMarkdown(
            [
                '**单条 Bug 操作与追问**',
                '- **@机器人 bugid status**：查看单条 Bug 禅道最新状态与本地进度',
                '- **@机器人 bugid analysis**：检查禅道状态并开始根因分析',
                '- **@机器人 bugid force**：强制启动分析或锁定会话（不自动关闭）',
                '- **@机器人 bugid close**：中断当前任务并关闭会话',
                '- **@机器人 bugid 你的问题**：在已有会话中继续向 Agent 追问',
            ].join('\n'),
        )
            .addDivider()
            .addMarkdown(
                [
                    '**群聊列表与群管理**',
                    '- **@机器人 status** 或 **@机器人 list**：合并查看禅道指派与本地会话状态',
                    '- **@机器人 list active / failed / closed / all**：按状态筛选 Bug 列表',
                    '- **@机器人 id**：查看当前群 Chat ID',
                    '- **@机器人 claim 口令**：绑定或恢复当前群的本地 BugRCA 实例',
                    '- **@机器人 member add @同事 / remove @同事 / list**：管理本群协作者权限',
                    '- **@机器人 help**：显示本使用指南',
                ].join('\n'),
            )
            .addNote(
                '快捷用法：直接引用回复 Bug 卡片即可追问或回复 analysis / force / close（群内命令无需 / 前缀）。',
            );
    }

    return card;
}

/**
 * Builds guidance cards for unrecognized or malformed Feishu group messages using the unified help layout.
 */
export function buildFormatErrorCard(
    createCard: () => CardBuilder,
    invalid: Extract<ParsedFeishuCommand, { kind: 'invalid' }>,
    bugUrl?: string,
    options?: {
        role?: GroupRole | undefined;
    },
): CardBuilder {
    const isCollaborator = options?.role === 'collaborator';
    if (invalid.reason === 'missing_action' && invalid.bugId !== undefined) {
        const commands = isCollaborator
            ? [
                  `- @机器人 ${invalid.bugId} status：查看该 Bug 实时状态与目录信息`,
                  `- @机器人 ${invalid.bugId} 你的问题：与 Agent 继续对话`,
              ]
            : [
                  `- @机器人 ${invalid.bugId} status：查看该 Bug 实时状态与目录信息`,
                  `- @机器人 ${invalid.bugId} analysis：检查状态并开始分析`,
                  `- @机器人 ${invalid.bugId} force：强制开启或锁定会话`,
                  `- @机器人 ${invalid.bugId} close：强制中断并关闭会话`,
                  `- @机器人 ${invalid.bugId} 你的问题：与 Agent 继续对话`,
              ];
        return buildBugCard(createCard, {
            bugId: invalid.bugId,
            color: 'orange',
            ...(bugUrl !== undefined && { bugUrl }),
            markdown: ['请在 Bug 编号后补充操作指令或对话内容：', ...commands].join('\n'),
        });
    }

    if (invalid.reason === 'invalid_list_filter') {
        const badToken = invalid.invalidFilter ? stripPlainBackticks(invalid.invalidFilter) : '';
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: badToken
                ? `不支持的列表筛选参数：${badToken}`
                : '不支持的列表筛选参数，请参考以下可用指令：',
        });
    }

    if (invalid.reason === 'non_text') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: '当前仅支持文本消息，请参考以下群聊指令发送：',
        });
    }

    if (invalid.reason === 'invalid_bug_id') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: 'Bug 编号必须为正整数（例如 @机器人 59888 status），请参考以下指令格式：',
        });
    }

    if (invalid.reason === 'slash_command_disallowed') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: '群聊命令已取消 / 前缀，请直接 @机器人 后输入指令（例如 @机器人 status 或 @机器人 59888 analysis）：',
        });
    }

    if (invalid.reason === 'missing_claim_token' || invalid.reason === 'invalid_claim_command') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: 'claim 绑定指令格式：@机器人 claim 口令',
        });
    }

    if (invalid.reason === 'invalid_member_command' || invalid.reason === 'missing_member_target') {
        return buildHelpCard(createCard, {
            color: 'orange',
            role: options?.role,
            notice: '成员管理指令格式：@机器人 member add @同事、@机器人 member remove @同事 或 @机器人 member list',
        });
    }

    if (invalid.reason === 'unknown_command') {
        return buildHelpCard(createCard, {
            color: 'blue',
            role: options?.role,
            notice: '未匹配到明确指令，以下为当前群聊可用指令（无需 / 前缀）：',
        });
    }

    return buildHelpCard(createCard, {
        role: options?.role,
        ...(invalid.reason === 'empty' && {
            color: 'orange',
            notice: '请输入具体的指令或追问内容：',
        }),
    });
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

function escapeMarkdownLinkLabel(text: string): string {
    return stripPlainBackticks(text)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
        .trim();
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

    const updatedPart = entry.updatedAt ? ` · ${formatLocalTimestamp(entry.updatedAt)}` : '';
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
            .addNote('可发送 @机器人 bugid status 查看单条详情，或 @机器人 help 查看全部指令');
    }

    const headerText = `${headerLines.join('\n')}\n\n`;
    const reserveSuffix = `\n\n已省略其余 ${totalEntries} 项，可发送 @机器人 list active、@机器人 list failed 或 @机器人 list closed 缩小范围。`;
    const bodyBudget = Math.max(headerText.length + 120, maxLen - reserveSuffix.length);

    const renderedParts: string[] = [headerText.trimEnd()];
    let renderedLength = renderedParts[0]!.length;
    let renderedCount = 0;
    let truncated = false;

    for (const section of nonEmptySections) {
        const sectionHeader = `\n\n### ${stripPlainBackticks(section.heading)}`;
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
            `\n\n已省略其余 ${omittedCount} 项，可发送 @机器人 list active、@机器人 list failed 或 @机器人 list closed 缩小范围。`,
        );
    }

    const finalMarkdown = stripPlainBackticks(renderedParts.join(''));
    return createCard()
        .setTitle(title, color)
        .addMarkdown(finalMarkdown)
        .addNote('发送 @机器人 bugid status 查看详情 · @机器人 list all 查看全部 · @机器人 help 查看指令');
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
