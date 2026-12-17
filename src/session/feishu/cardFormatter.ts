import { type CardBuilder, type CardColorTheme } from '../../notification';
import { type BugId } from '../../zentao';
import { type ParsedFeishuCommand } from './types';

export const DEFAULT_MAX_CARD_MARKDOWN_LENGTH = 12_000;

export interface BugCardField {
    label: string;
    value: string;
    isShort?: boolean | undefined;
}

export interface BugCardOptions {
    bugId: BugId | number;
    color: CardColorTheme;
    markdown: string;
    fields?: readonly BugCardField[] | undefined;
    bugLogDir?: string | undefined;
    maxMarkdownLength?: number | undefined;
}

export interface TruncatedTextResult {
    text: string;
    truncated: boolean;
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
            ? `\n\n...\n\n> 内容过长已截断，完整内容请查看本地 BugLog 目录：\`${bugLogDir}\``
            : '\n\n...\n\n> 内容过长已截断，完整内容请查看本地 BugLog 目录。';

    if (normalizedLimit <= suffix.length) {
        return {
            text: sliceWithoutBrokenSurrogate(text, normalizedLimit),
            truncated: true,
        };
    }

    const headBudget = normalizedLimit - suffix.length;
    const head = sliceWithoutBrokenSurrogate(text, headBudget).trimEnd();
    return {
        text: `${head}${suffix}`,
        truncated: true,
    };
}

/**
 * Builds a standardized Markdown card titled `Bug #<bugId>` using {@link CardBuilder}.
 */
export function buildBugCard(
    createCard: () => CardBuilder,
    options: BugCardOptions,
): CardBuilder {
    const card = createCard().setTitle(`Bug #${options.bugId}`, options.color);

    if (options.fields && options.fields.length > 0) {
        card.addFields(
            options.fields.map((field) => ({
                label: field.label,
                value: field.value,
                ...(field.isShort !== undefined && { isShort: field.isShort }),
            })),
        );
    }

    const { text } = truncateCardMarkdown(
        options.markdown,
        options.maxMarkdownLength ?? DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
        options.bugLogDir,
    );
    card.addMarkdown(text);

    return card;
}

/**
 * Builds a usage-guidance Markdown card for malformed or unprefixed Feishu messages.
 */
export function buildFormatErrorCard(
    createCard: () => CardBuilder,
    invalid: Extract<ParsedFeishuCommand, { kind: 'invalid' }>,
): CardBuilder {
    if (invalid.reason === 'missing_action' && invalid.bugId !== undefined) {
        return buildBugCard(createCard, {
            bugId: invalid.bugId,
            color: 'orange',
            markdown: [
                '请在 Bug 编号后补充操作指令或对话内容：',
                `- \`/${invalid.bugId} analysis\`：检查状态并开始分析`,
                `- \`/${invalid.bugId} force\`：强制开启或锁定会话`,
                `- \`/${invalid.bugId} close\`：强制中断并关闭会话`,
                `- \`/${invalid.bugId} <你的问题>\`：与 Agent 继续对话`,
            ].join('\n'),
        });
    }

    const headline =
        invalid.reason === 'non_text'
            ? '当前仅支持文本消息，请在消息开头添加 `/<bugId>`。'
            : invalid.reason === 'invalid_bug_id'
              ? 'Bug 编号必须为正整数，请以 `/<bugId>` 开头。'
              : '指令格式错误：所有发送给 BugRCA 的消息都必须以 `/<bugId>` 开头。';

    return createCard()
        .setTitle('指令格式错误', 'orange')
        .addMarkdown(
            [
                headline,
                '',
                '可用示例：',
                '- `/59888 analysis`：检查状态并开始分析',
                '- `/59888 force`：强制开启或锁定会话',
                '- `/59888 close`：强制中断并关闭会话',
                '- `/59888 这里为什么为空？`：与 Agent 对话',
            ].join('\n'),
        );
}
