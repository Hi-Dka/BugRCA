import { type CardBuilder, type CardColorTheme, type CardKpiItem } from '@bugrca/shared';
import { formatLocalTimestamp, stripPlainBackticks } from '@bugrca/shared';
import { buildBugCard } from './bugCard';
import {
    type BugListCardOptions,
    type BugListEntryView,
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    type SingleBugStatusCardOptions,
} from './types';

/**
 * Escapes markdown link-label characters in `text` by stripping backticks, collapsing newlines to spaces, and escaping square brackets.
 *
 * @param text - Raw label text to sanitize for use inside a Markdown link.
 * @returns The sanitized and trimmed link label string.
 */
function escapeMarkdownLinkLabel(text: string): string {
    return stripPlainBackticks(text)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
        .trim();
}

/**
 * Formats an inline Feishu Card 2.0 `<text_tag>` badge for a bug's local session state.
 *
 * @param entry - View model describing a single bug's local session state.
 * @returns Inline `<text_tag>` markup representing the local status.
 */
function formatLocalStatusBadge(entry: BugListEntryView): string {
    if (!entry.localStatus) {
        return `<text_tag color='neutral'>待启动</text_tag>`;
    }
    const isInterrupted =
        (entry.localStatus === 'active' || entry.localStatus === 'force') &&
        entry.initialStopReason !== undefined &&
        entry.initialStopReason !== 'end_turn';

    switch (entry.localStatus) {
        case 'analyzing':
            return `<text_tag color='blue'>分析中</text_tag>`;
        case 'active':
            return isInterrupted
                ? `<text_tag color='orange'>已中断</text_tag>`
                : `<text_tag color='green'>活跃</text_tag>`;
        case 'force':
            return isInterrupted
                ? `<text_tag color='orange'>锁定·中断</text_tag>`
                : `<text_tag color='orange'>已锁定</text_tag>`;
        case 'failed':
            return `<text_tag color='red'>失败</text_tag>`;
        case 'closed':
            return `<text_tag color='neutral'>已关闭</text_tag>`;
        case 'force_closed':
            return `<text_tag color='neutral'>已强关</text_tag>`;
    }
}

/**
 * Formats a single bug list entry as a Markdown bullet line combining an inline status badge, ZenTao state, assignee, and timestamp.
 *
 * @param entry - View model describing a single bug's ZenTao and local session state.
 * @returns The formatted Markdown list item line.
 */
function formatListEntryLine(entry: BugListEntryView): string {
    const label = entry.url
        ? `[#${entry.bugId} ${escapeMarkdownLinkLabel(entry.title)}](${entry.url})`
        : `#${entry.bugId} ${stripPlainBackticks(entry.title).replace(/[\r\n]+/g, ' ').trim()}`;

    const badge = formatLocalStatusBadge(entry);
    const zentaoLabel = entry.zentaoStatus
        ? `禅道:${stripPlainBackticks(entry.zentaoStatus)}`
        : entry.inZenTaoAssigned
          ? '禅道:指派中'
          : '禅道:未在指派列表';
    const assigneeLabel = entry.assignedTo
        ? `(${stripPlainBackticks(entry.assignedTo)})`
        : '';

    const updatedPart = entry.updatedAt ? ` · ${formatLocalTimestamp(entry.updatedAt)}` : '';
    return `- ${badge} **${label}** · ${zentaoLabel}${assigneeLabel}${updatedPart}`;
}

/**
 * Builds the KPI summary row items for a global bug status/list card.
 *
 * @param options - Bug list card options containing counts and tracker totals.
 * @returns Ordered array of `CardKpiItem` entries.
 */
function buildStatusKpiItems(options: BugListCardOptions): CardKpiItem[] {
    const closedTotal = options.counts.closed + options.counts.forceClosed;
    const makeItem = (
        label: string,
        value: string | number,
        color?: CardColorTheme,
    ): CardKpiItem => {
        const item: CardKpiItem = { label, value };
        if (color !== undefined) item.color = color;
        return item;
    };

    return [
        makeItem('禅道指派', options.zenTaoTotalCount ?? '-'),
        makeItem('待启动', options.counts.pendingTracker),
        makeItem(
            '分析中',
            options.counts.analyzing,
            options.counts.analyzing > 0 ? 'blue' : undefined,
        ),
        makeItem('活跃', options.counts.active, options.counts.active > 0 ? 'green' : undefined),
        makeItem('锁定', options.counts.force, options.counts.force > 0 ? 'orange' : undefined),
        makeItem('失败', options.counts.failed, options.counts.failed > 0 ? 'red' : undefined),
        makeItem('已关闭', closedTotal),
    ];
}

/**
 * Builds a merged ZenTao + local session list card with a structured KPI summary bar and inline status badges.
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
    const headerColor: CardColorTheme =
        options.zenTaoWarning || options.counts.failed > 0 ? 'orange' : 'wathet';
    const card = createCard()
        .setTitle(title, headerColor)
        .setIcon('list_outlined', headerColor)
        .setWidthMode('fill');

    if (options.filter) {
        card.addHeaderTag(options.filter, 'blue');
    }
    if (options.zenTaoWarning) {
        card.addHeaderTag('禅道离线', 'orange');
    } else if (options.counts.failed > 0) {
        card.addHeaderTag(`${options.counts.failed} 项失败`, 'red');
    }

    card.addKpiRow(buildStatusKpiItems(options));

    if (options.zenTaoWarning) {
        card.addMarkdown(
            `实时拉取禅道失败（${stripPlainBackticks(options.zenTaoWarning)}），以下仅显示本地会话数据。`,
        );
    }

    const nonEmptySections = options.sections.filter((s) => s.entries.length > 0);
    const totalEntries = nonEmptySections.reduce((sum, s) => sum + s.entries.length, 0);
    if (totalEntries === 0) {
        return card
            .addMarkdown('当前没有符合条件的 Bug 记录。')
            .addNote('可发送 @机器人 bugid status 查看单条详情，或 @机器人 help 查看全部指令');
    }

    const reserveSuffix = `\n\n已省略其余 ${totalEntries} 项，可发送 @机器人 list active、@机器人 list failed 或 @机器人 list closed 缩小范围。`;
    const bodyBudget = Math.max(240, maxLen - reserveSuffix.length);

    const renderedParts: string[] = [];
    let renderedLength = 0;
    let renderedCount = 0;
    let truncated = false;

    for (const section of nonEmptySections) {
        const prefix = renderedParts.length === 0 ? '' : '\n\n';
        const sectionHeader = `${prefix}### ${stripPlainBackticks(section.heading)}`;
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
    return card
        .addMarkdown(finalMarkdown)
        .addNote('发送 @机器人 bugid status 查看详情 · @机器人 list all 查看全部 · @机器人 help 查看指令');
}

/**
 * Builds the `<bugId> status` card displaying merged live ZenTao and local session metadata.
 */
export function buildSingleBugStatusCard(
    createCard: () => CardBuilder,
    options: SingleBugStatusCardOptions,
): CardBuilder {
    const lines: string[] = [];
    if (options.zentaoWarning) {
        lines.push(`实时拉取禅道失败（${stripPlainBackticks(options.zentaoWarning)}），以下仅展示本地状态。`, '');
    }
    for (const line of options.detailLines) {
        lines.push(stripPlainBackticks(line));
    }

    return buildBugCard(createCard, {
        bugId: options.bugId,
        color: options.color === 'blue' ? 'wathet' : options.color,
        icon: 'bug_outlined',
        widthMode: 'fill',
        ...(options.bugTitle !== undefined && { bugTitle: stripPlainBackticks(options.bugTitle) }),
        ...(options.bugUrl !== undefined && { bugUrl: options.bugUrl }),
        ...(options.fields !== undefined && { fields: options.fields }),
        markdown: lines.join('\n'),
        ...(options.footerNote !== undefined && { footerNote: stripPlainBackticks(options.footerNote) }),
    });
}
