import {
    type CardBuilder,
    formatMarkdownForFeishuCardV2,
} from '@bugrca/shared';
import { sliceUtf16Safe, stripPlainBackticks } from '@bugrca/shared';
import { type BugId } from '../../zentao';
import { splitReportForCollapsiblePanel } from '../../session';
import { truncateCardMarkdown } from './markdownTruncate';
import {
    BRIEF_REPORT_MAX_CHARS,
    BRIEF_REPORT_MAX_LINES,
    type BugCardOptions,
    type CardReportPresentation,
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    MAX_BUG_HEADER_TITLE_CHARS,
    REPORT_COLLAPSE_MIN_CHARS,
    REPORT_COLLAPSE_MIN_LINES,
} from './types';

/**
 * Formats the default ZenTao web URL (`<baseUrl>/bug-view-<bugId>.html`) for a bug.
 */
export function buildZenTaoBugUrl(
    baseUrl: string | undefined,
    bugId: BugId | number,
): string | undefined {
    const normalized = baseUrl?.trim().replace(/\/+$/, '');
    if (!normalized) {
        return undefined;
    }
    return `${normalized}/bug-view-${bugId}.html`;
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
    return `${sliceUtf16Safe(combined, budget).trimEnd()}...`;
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
    const rawColor = options.color ?? 'wathet';
    const templateColor = rawColor === 'blue' || rawColor === 'default' ? 'wathet' : rawColor;
    const iconColor = options.iconColor ?? templateColor;
    const card = createCard()
        .setTitle(formatBugCardHeaderTitle(options.bugId, options.bugTitle), templateColor)
        .setIcon(options.icon ?? 'bug_outlined', iconColor)
        .setWidthMode(options.widthMode ?? 'fill');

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
 * Splits an agent report or reply into a visible lead body plus an optional Card 2.0
 * `collapsible_panel` detail payload using explicit `detailSeparator` or plain length thresholds.
 */
export function buildCardReportPresentation(
    text: string,
    detailSeparator?: string,
): CardReportPresentation {
    const trimmed = text.trim();
    const split = splitReportForCollapsiblePanel(trimmed, {
        minCollapseChars: REPORT_COLLAPSE_MIN_CHARS,
        minCollapseLines: REPORT_COLLAPSE_MIN_LINES,
        maxBriefChars: BRIEF_REPORT_MAX_CHARS,
        maxBriefLines: BRIEF_REPORT_MAX_LINES,
        ...(detailSeparator !== undefined && { detailSeparator }),
    });

    const formattedLead =
        formatMarkdownForFeishuCardV2(split.leadMarkdown) ||
        formatMarkdownForFeishuCardV2(trimmed) ||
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
