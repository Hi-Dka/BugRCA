import { type CardBuilder, type CardButtonType, type CardColorTheme } from '../../notification';
import { type BugId } from '../../zentao';
import {
    extractCollapsedReportPreview,
    formatMarkdownForFeishuCard,
    normalizeRcaReportMarkdown,
} from '../reportFormat';
import { type ParsedFeishuCommand } from './types';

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

function escapeMarkdownLinkLabel(text: string): string {
    return text.replace(/[\r\n]+/g, ' ').replace(/\[/g, '\\[').replace(/\]/g, '\\]').trim();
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
                `- /${invalid.bugId} analysis：检查状态并开始分析`,
                `- /${invalid.bugId} force：强制开启或锁定会话`,
                `- /${invalid.bugId} close：强制中断并关闭会话`,
                `- /${invalid.bugId} <你的问题>：与 Agent 继续对话`,
            ].join('\n'),
        });
    }

    const headline =
        invalid.reason === 'non_text'
            ? '当前仅支持文本消息，请在消息开头添加 /<bugId>。'
            : invalid.reason === 'invalid_bug_id'
              ? 'Bug 编号必须为正整数，请以 /<bugId> 开头。'
              : '指令格式错误：所有发送给 BugRCA 的消息都必须以 /<bugId> 开头。';

    return createCard()
        .setTitle('指令格式错误', 'orange')
        .addMarkdown(
            [
                headline,
                '',
                '可用示例：',
                '- /59888 analysis：检查状态并开始分析',
                '- /59888 force：强制开启或锁定会话',
                '- /59888 close：强制中断并关闭会话',
                '- /59888 这里为什么为空？：与 Agent 对话',
            ].join('\n'),
        );
}
