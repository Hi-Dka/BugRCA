import { type PermissionRequestContext } from '../../agent';
import {
    type CardBuilder,
    type CardColorTheme,
    type CardHeaderTagColor,
} from '@bugrca/shared';
import { isRecord, sliceUtf16Safe } from '@bugrca/shared';
import { formatBugCardHeaderTitle } from '../cards';
import {
    type CardRenderSnapshot,
    PERMISSION_ACTION_KIND,
    type ResolutionReason,
} from './permissionTypes';

const MAX_INPUT_PREVIEW_CHARS = 1500;
const GENERIC_EXECUTE_LABELS = new Set(['shell', 'bash', 'sh', 'execute', 'exec']);

/**
 * Wraps a permission input preview in a Markdown fenced code block, switching to four backticks if the content contains triple backticks.
 *
 * @param preview - Preview payload containing the fence language (`'bash'` or `'json'`) and text content.
 * @returns The fenced Markdown code block string.
 */
function formatCommandCodeBlock(preview: { lang: 'bash' | 'json'; content: string }): string {
    const fence = preview.content.includes('```') ? '````' : '```';
    return `${fence}${preview.lang}\n${preview.content}\n${fence}`;
}

/**
 * Truncates `text` to at most `maxChars` UTF-16-safe characters and appends a truncation marker when shortened.
 *
 * @param text - Preview string to truncate.
 * @param maxChars - Optional maximum character length; defaults to `MAX_INPUT_PREVIEW_CHARS`.
 * @returns The original text when within limit, or the truncated text with a suffix.
 */
function truncatePreview(text: string, maxChars: number = MAX_INPUT_PREVIEW_CHARS): string {
    if (text.length <= maxChars) {
        return text;
    }
    return `${sliceUtf16Safe(text, maxChars)}\n... (truncated)`;
}

/**
 * Extracts and truncates a displayable command or JSON input preview from a permission request context.
 * Prefers string `rawInput`, then `command`/`cmd`/`input` fields or serialized JSON from record `rawInput`, and finally `context.title`.
 *
 * @param context - ACP permission request context describing the tool invocation.
 * @returns A preview object with language and truncated content, or `undefined` when no previewable input exists.
 */
export function formatPermissionInputPreview(
    context: PermissionRequestContext,
): { lang: 'bash' | 'json'; content: string } | undefined {
    const raw = context.rawInput;
    if (typeof raw === 'string' && raw.trim().length > 0) {
        return {
            lang: context.kind === 'execute' ? 'bash' : 'json',
            content: truncatePreview(raw.trim()),
        };
    }

    if (isRecord(raw)) {
        for (const key of ['command', 'cmd', 'input']) {
            const val = raw[key];
            if (typeof val === 'string' && val.trim().length > 0) {
                return {
                    lang: 'bash',
                    content: truncatePreview(val.trim()),
                };
            }
        }
        try {
            const serialized = JSON.stringify(raw, null, 2);
            if (serialized && serialized !== '{}') {
                return {
                    lang: 'json',
                    content: truncatePreview(serialized),
                };
            }
        } catch {
            // Fall through when rawInput cannot be serialized cleanly.
        }
    }

    if (typeof context.title === 'string' && context.title.trim().length > 0) {
        return {
            lang: context.kind === 'execute' ? 'bash' : 'json',
            content: truncatePreview(context.title.trim()),
        };
    }

    return undefined;
}

/**
 * Resolves a concise human-readable tool label from `context.name` or `context.title`, filtering out overly long, multiline, duplicate, or generic shell labels.
 *
 * @param context - ACP permission request context.
 * @param inputPreview - Previously extracted input preview used to avoid repeating identical text.
 * @returns A concise tool label string, or `undefined` when no suitable label is available.
 */
export function resolvePermissionToolLabel(
    context: PermissionRequestContext,
    inputPreview: { lang: 'bash' | 'json'; content: string } | undefined,
): string | undefined {
    const candidates = [context.name?.trim(), context.title?.trim()];
    for (const candidate of candidates) {
        if (!candidate || candidate.length === 0) {
            continue;
        }
        if (candidate.length > 60 || candidate.includes('\n')) {
            continue;
        }
        if (candidate === inputPreview?.content) {
            continue;
        }
        if (context.kind === 'execute' && GENERIC_EXECUTE_LABELS.has(candidate.toLowerCase())) {
            continue;
        }
        return candidate;
    }

    return undefined;
}

/**
 * Formats a timeout duration in milliseconds as a concise Chinese minute or second label.
 *
 * @param ms - Timeout duration in milliseconds.
 * @returns A formatted timeout label such as `5 分钟` or `30 秒`.
 */
function formatTimeoutLabel(ms: number): string {
    if (ms >= 60_000 && ms % 60_000 === 0) {
        return `${ms / 60_000} 分钟`;
    }
    return `${Math.max(1, Math.ceil(ms / 1000))} 秒`;
}

/**
 * Returns the visual theme, header tag, status line, and toast metadata corresponding to a permission resolution reason.
 *
 * @param reason - Terminal resolution reason for a permission approval request.
 * @returns An object with card color, tag text/color, Markdown status line, and Feishu toast metadata.
 */
export function permissionResolutionMeta(reason: ResolutionReason): {
    color: CardColorTheme;
    tagText: string;
    tagColor: CardHeaderTagColor;
    statusLine: string;
    toastType: 'success' | 'info';
    toastContent: string;
} {
    switch (reason) {
        case 'allow_once':
            return {
                color: 'green',
                tagText: '已允许',
                tagColor: 'green',
                statusLine: '✅ **审批结果：已允许本次执行**',
                toastType: 'success',
                toastContent: '已允许本次执行',
            };
        case 'allow_always':
            return {
                color: 'green',
                tagText: '已记住',
                tagColor: 'green',
                statusLine: '✅ **审批结果：已允许（本会话记住）**',
                toastType: 'success',
                toastContent: '已允许此类操作',
            };
        case 'reject_once':
            return {
                color: 'red',
                tagText: '已拒绝',
                tagColor: 'red',
                statusLine: '🚫 **审批结果：已拒绝执行**',
                toastType: 'info',
                toastContent: '已拒绝本次执行',
            };
        case 'timeout':
            return {
                color: 'grey',
                tagText: '已超时',
                tagColor: 'neutral',
                statusLine: '⏰ **审批结果：等待超时，已自动拒绝**',
                toastType: 'info',
                toastContent: '审批超时已自动拒绝',
            };
        case 'turn_timeout':
            return {
                color: 'grey',
                tagText: '已超时',
                tagColor: 'neutral',
                statusLine: '⏰ **审批结果：本轮分析已超时，审批已自动取消**',
                toastType: 'info',
                toastContent: '本轮分析已超时',
            };
        case 'aborted':
            return {
                color: 'grey',
                tagText: '已中止',
                tagColor: 'neutral',
                statusLine: '⏹️ **审批结果：会话已中止，审批已取消**',
                toastType: 'info',
                toastContent: '会话已中止',
            };
    }
}

/**
 * Creates a base Feishu permission card initialized with the bug-scoped approval title, theme color, and header status tag.
 *
 * @param createCard - Factory returning a fresh {@link CardBuilder}.
 * @param snapshot - Captured permission request metadata for rendering.
 * @param color - Card header color theme.
 * @param tag - Header tag text and color.
 * @returns The initialized {@link CardBuilder} instance.
 */
function createBasePermissionCard(
    createCard: () => CardBuilder,
    snapshot: CardRenderSnapshot,
    color: CardColorTheme,
    tag: { text: string; color: CardHeaderTagColor },
): CardBuilder {
    const headerTitle = formatBugCardHeaderTitle(snapshot.bugId, snapshot.bugTitle);
    return createCard()
        .setTitle(headerTitle, color)
        .setIcon('shield_outlined', color)
        .addHeaderTag(tag.text, tag.color)
        .setWidthMode('fill');
}

/**
 * Builds the one-line Markdown summary describing the tool operation requested for approval.
 *
 * @param snapshot - Captured permission request metadata including `toolKind` and optional `toolLabel`.
 * @returns The formatted Chinese operation summary line.
 */
function formatOperationSummary(snapshot: CardRenderSnapshot): string {
    if (snapshot.toolKind === 'execute') {
        return snapshot.toolLabel
            ? `请求执行终端命令（${snapshot.toolLabel}）：`
            : '请求执行未命中白名单的命令：';
    }
    return snapshot.toolLabel
        ? `请求执行 ${snapshot.toolKind} 操作（${snapshot.toolLabel}）：`
        : `请求执行 ${snapshot.toolKind} 操作：`;
}

/**
 * Builds an interactive pending permission approval card with operation preview, approve/deny buttons, and a timeout note.
 *
 * @param createCard - Factory returning a fresh {@link CardBuilder}.
 * @param snapshot - Captured permission request metadata for rendering.
 * @param requestId - Unique approval request identifier embedded in button action values.
 * @param approvalTimeoutMs - Timeout duration in milliseconds displayed in the footer note.
 * @returns The populated pending approval {@link CardBuilder}.
 */
export function buildPendingPermissionCard(
    createCard: () => CardBuilder,
    snapshot: CardRenderSnapshot,
    requestId: string,
    approvalTimeoutMs: number,
): CardBuilder {
    const card = createBasePermissionCard(createCard, snapshot, 'orange', {
        text: '待确认',
        color: 'orange',
    });
    const summary = formatOperationSummary(snapshot);
    const bodyMarkdown = snapshot.inputPreview
        ? `${summary}\n\n${formatCommandCodeBlock(snapshot.inputPreview)}`
        : summary;
    card.addMarkdown(bodyMarkdown);

    card.addButton('允许本次', {
        type: 'primary',
        value: {
            kind: PERMISSION_ACTION_KIND,
            requestId,
            decision: 'allow_once',
        },
    });

    if (snapshot.allowAlwaysOffered) {
        card.addButton('总是允许', {
            type: 'default',
            value: {
                kind: PERMISSION_ACTION_KIND,
                requestId,
                decision: 'allow_always',
            },
        });
    }

    card.addButton('拒绝', {
        type: 'danger',
        value: {
            kind: PERMISSION_ACTION_KIND,
            requestId,
            decision: 'reject_once',
        },
    });

    card.addNote(
        `请在 ${formatTimeoutLabel(approvalTimeoutMs)} 内确认，超时或中止将自动拒绝。`,
        'plain_text',
    );

    return card;
}

/**
 * Builds a non-interactive resolved permission card reflecting the final approval, rejection, timeout, or abort outcome.
 *
 * @param createCard - Factory returning a fresh {@link CardBuilder}.
 * @param snapshot - Captured permission request metadata for rendering.
 * @param reason - Terminal resolution reason determining the card styling and status text.
 * @returns The populated resolved {@link CardBuilder}.
 */
export function buildResolvedPermissionCard(
    createCard: () => CardBuilder,
    snapshot: CardRenderSnapshot,
    reason: ResolutionReason,
): CardBuilder {
    const meta = permissionResolutionMeta(reason);
    const card = createBasePermissionCard(createCard, snapshot, meta.color, {
        text: meta.tagText,
        color: meta.tagColor,
    });
    const headerLine = `${meta.statusLine}\n${formatOperationSummary(snapshot)}`;
    const bodyMarkdown = snapshot.inputPreview
        ? `${headerLine}\n\n${formatCommandCodeBlock(snapshot.inputPreview)}`
        : headerLine;
    card.addMarkdown(bodyMarkdown);

    return card;
}
