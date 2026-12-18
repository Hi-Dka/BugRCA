import { randomUUID } from 'node:crypto';
import { type PermissionDecision, type PermissionRequestContext, type PermissionRequestHandler } from '../../agent';
import {
    type CardActionEvent,
    type CardActionHandler,
    type CardBuilder,
    type CardColorTheme,
    type CardHeaderTagColor,
    type FeishuCardPayload,
    type ReceiverTarget,
    type ReplyOptions,
    type SendCardOptions,
    type SendMessageResult,
    resolveDefaultReceiverTarget,
} from '../../notification';
import { isRecord, logger } from '../../utils';
import { type BugId } from '../../zentao';
import { SessionError } from '../errors/SessionError';
import {
    type BugSessionRecord,
    type CreateFeishuBindingInput,
    type FeishuBindingRecord,
    type PermissionApprovalContext,
} from '../types/SessionTypes';
import { formatBugCardHeaderTitle } from './cardFormatter';

const log = logger.tag('FeishuPermission');

const MAX_INPUT_PREVIEW_CHARS = 1500;
const PERMISSION_ACTION_KIND = 'bugrca_permission';

type InteractiveApprovalDecision = 'allow_once' | 'allow_always' | 'reject_once';
type ResolutionReason = InteractiveApprovalDecision | 'timeout' | 'turn_timeout' | 'aborted';

export interface FeishuPermissionNotificationAdapter {
    replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult>;
    sendCard(
        target: ReceiverTarget | undefined,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: SendCardOptions,
    ): Promise<SendMessageResult>;
    patchCard?: (
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ) => Promise<void>;
    createCard(): CardBuilder;
    onCardAction(handler: CardActionHandler): () => void;
}

export interface FeishuPermissionStore {
    getSession?(bugId: BugId | number): BugSessionRecord | undefined;
    listFeishuBindingsByBugId(bugId: BugId | number): FeishuBindingRecord[];
    bindFeishuMessage?: ((input: CreateFeishuBindingInput, now?: string) => FeishuBindingRecord) | undefined;
    getDefaultFeishuTarget?: (() => ReceiverTarget | undefined) | undefined;
}

export interface FeishuPermissionCoordinatorConfig {
    notification: FeishuPermissionNotificationAdapter;
    store?: FeishuPermissionStore | undefined;
    zentaoBaseUrl?: string | undefined;
    defaultUserId?: string | undefined;
    defaultOpenId?: string | undefined;
    defaultChatId?: string | undefined;
    allowedChatIds?: readonly string[] | undefined;
    allowedUserIds?: readonly string[] | undefined;
    allowedOpenIds?: readonly string[] | undefined;
    approvalTimeoutMs: number;
    fallbackDecision?: PermissionDecision | undefined;
}

interface CardRenderSnapshot {
    bugId: BugId;
    bugTitle?: string | undefined;
    toolKind: string;
    toolLabel?: string | undefined;
    inputPreview?: { lang: 'bash' | 'json'; content: string } | undefined;
    allowAlwaysOffered: boolean;
}

interface PendingApprovalEntry {
    requestId: string;
    snapshot: CardRenderSnapshot;
    sentMessageId: string;
    terminalPatchReason?: 'timeout' | 'turn_timeout' | 'aborted' | undefined;
    settle: (decision: PermissionDecision, reason: ResolutionReason) => void;
}

function formatCommandCodeBlock(preview: { lang: 'bash' | 'json'; content: string }): string {
    const fence = preview.content.includes('```') ? '````' : '```';
    return `${fence}${preview.lang}\n${preview.content}\n${fence}`;
}

const GENERIC_EXECUTE_LABELS = new Set(['shell', 'bash', 'sh', 'execute', 'exec']);

function truncatePreview(text: string, maxChars: number = MAX_INPUT_PREVIEW_CHARS): string {
    if (text.length <= maxChars) {
        return text;
    }
    return `${text.slice(0, maxChars)}\n... (truncated)`;
}

function formatInputPreview(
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

function resolveToolLabel(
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
        if (
            context.kind === 'execute' &&
            GENERIC_EXECUTE_LABELS.has(candidate.toLowerCase())
        ) {
            continue;
        }
        return candidate;
    }

    return undefined;
}

function formatTimeoutLabel(ms: number): string {
    if (ms >= 60_000 && ms % 60_000 === 0) {
        return `${ms / 60_000} 分钟`;
    }
    return `${Math.max(1, Math.ceil(ms / 1000))} 秒`;
}

function isTurnTimeoutAbortReason(reason: unknown): boolean {
    return typeof reason === 'object' && reason !== null && (reason as { kind?: unknown }).kind === 'timeout';
}

function isInteractiveDecision(value: unknown): value is InteractiveApprovalDecision {
    return value === 'allow_once' || value === 'allow_always' || value === 'reject_once';
}

function resolutionMeta(reason: ResolutionReason): {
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
 * Bridges ACP `session/request_permission` prompts to interactive Feishu approval cards
 * and `card.action.trigger` callbacks, pausing the requesting agent turn until the user
 * approves, denies, times out, or aborts the session.
 */
export class FeishuPermissionCoordinator {
    private readonly approvalTimeoutMs: number;
    private readonly fallbackDecision: PermissionDecision;
    private readonly allowedChatIds: ReadonlySet<string>;
    private readonly hasChatAllowlist: boolean;
    private readonly allowedUserIds: ReadonlySet<string>;
    private readonly allowedOpenIds: ReadonlySet<string>;
    private readonly hasSenderAllowlist: boolean;
    private readonly pending = new Map<string, PendingApprovalEntry>();
    private unsubscribe: (() => void) | undefined;

    constructor(private readonly config: FeishuPermissionCoordinatorConfig) {
        const timeoutMs = config.approvalTimeoutMs;
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw SessionError.validation(
                'approvalTimeoutMs must be explicitly configured as a positive finite number',
            );
        }
        this.approvalTimeoutMs = timeoutMs;
        this.fallbackDecision = config.fallbackDecision ?? 'reject_once';
        this.allowedChatIds = new Set(
            (config.allowedChatIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        );
        this.hasChatAllowlist = this.allowedChatIds.size > 0;
        this.allowedUserIds = new Set(
            (config.allowedUserIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        );
        this.allowedOpenIds = new Set(
            (config.allowedOpenIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        );
        this.hasSenderAllowlist = this.allowedUserIds.size > 0 || this.allowedOpenIds.size > 0;
    }

    /**
     * Subscribes to inbound Feishu `card.action.trigger` events.
     */
    start(): void {
        if (this.unsubscribe) {
            return;
        }
        this.unsubscribe = this.config.notification.onCardAction((event) =>
            this.handleCardAction(event),
        );
    }

    /**
     * Unsubscribes from card callbacks and fails closed on any pending approval requests.
     */
    stop(): void {
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = undefined;
        }
        for (const entry of [...this.pending.values()]) {
            entry.settle(this.fallbackDecision, 'aborted');
        }
    }

    /**
     * Returns the number of currently awaiting Feishu permission approvals.
     */
    get pendingCount(): number {
        return this.pending.size;
    }

    /**
     * Creates a turn-scoped {@link PermissionRequestHandler} bound to `turnContext`.
     */
    createHandler(turnContext: PermissionApprovalContext): PermissionRequestHandler {
        return async (permContext: PermissionRequestContext): Promise<PermissionDecision> => {
            if (turnContext.signal?.aborted) {
                return 'cancel';
            }

            const bugTitle =
                turnContext.bugTitle ?? this.config.store?.getSession?.(turnContext.bugId)?.title;
            const allowAlwaysOffered = permContext.options.some(
                (opt) => opt.kind === 'allow_always',
            );

            const inputPreview = formatInputPreview(permContext);
            const toolLabel = resolveToolLabel(permContext, inputPreview);
            const snapshot: CardRenderSnapshot = {
                bugId: turnContext.bugId,
                ...(bugTitle !== undefined && { bugTitle }),
                toolKind: permContext.kind ?? 'unknown',
                ...(toolLabel !== undefined && { toolLabel }),
                ...(inputPreview !== undefined && { inputPreview }),
                allowAlwaysOffered,
            };

            const requestId = randomUUID();
            const card = this.buildPendingCard(snapshot, requestId);

            return new Promise<PermissionDecision>((resolve) => {
                let settled = false;
                let timer: ReturnType<typeof setTimeout> | undefined;

                const onAbort = (): void => {
                    const reason = isTurnTimeoutAbortReason(turnContext.signal?.reason)
                        ? 'turn_timeout'
                        : 'aborted';
                    entry.settle('cancel', reason);
                };

                const entry: PendingApprovalEntry = {
                    requestId,
                    snapshot,
                    sentMessageId: '',
                    settle: (decision: PermissionDecision, reason: ResolutionReason) => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        this.pending.delete(requestId);
                        if (timer !== undefined) {
                            clearTimeout(timer);
                            timer = undefined;
                        }
                        turnContext.signal?.removeEventListener('abort', onAbort);

                        if (reason === 'timeout' || reason === 'turn_timeout' || reason === 'aborted') {
                            if (entry.sentMessageId.trim().length > 0) {
                                this.patchTerminalCard(entry.sentMessageId, snapshot, reason);
                            } else {
                                entry.terminalPatchReason = reason;
                            }
                        }

                        resolve(decision);
                    },
                };

                this.pending.set(requestId, entry);

                if (turnContext.signal) {
                    if (turnContext.signal.aborted) {
                        entry.settle('cancel', 'aborted');
                        return;
                    }
                    turnContext.signal.addEventListener('abort', onAbort, { once: true });
                }

                timer = setTimeout(() => {
                    log.warn(
                        `Permission approval timed out after ${this.approvalTimeoutMs}ms for bug ${turnContext.bugId} (toolCallId=${permContext.toolCallId})`,
                    );
                    entry.settle(this.fallbackDecision, 'timeout');
                }, this.approvalTimeoutMs);
                timer.unref?.();

                void this.dispatchApprovalCard(turnContext, card)
                    .then((sent) => {
                        if (!sent) {
                            log.warn(
                                `No Feishu destination available for bug ${turnContext.bugId} permission request (${permContext.toolCallId}); failing closed`,
                            );
                            entry.settle(this.fallbackDecision, 'reject_once');
                            return;
                        }
                        entry.sentMessageId = sent.messageId;
                        if (settled && entry.terminalPatchReason !== undefined) {
                            this.patchTerminalCard(
                                sent.messageId,
                                snapshot,
                                entry.terminalPatchReason,
                            );
                        }
                    })
                    .catch((sendErr: unknown) => {
                        log.error(
                            `Failed sending Feishu permission approval card for bug ${turnContext.bugId}: ${String(sendErr)}`,
                        );
                        entry.settle(this.fallbackDecision, 'reject_once');
                    });
            });
        };
    }

    /**
     * Handles inbound `card.action.trigger` events matching BugRCA permission buttons.
     */
    handleCardAction(event: CardActionEvent): Record<string, unknown> | undefined {
        const value = event.actionValue;
        if (!value || value['kind'] !== PERMISSION_ACTION_KIND) {
            return undefined;
        }

        if (event.senderRole === 'collaborator') {
            return {
                toast: {
                    type: 'warning',
                    content: '仅群项目管理员可执行此审批操作',
                },
            };
        }

        if (!this.isAuthorizedOperator(event)) {
            return {
                toast: {
                    type: 'warning',
                    content: '无权限执行此审批操作',
                },
            };
        }

        const requestId = value['requestId'];
        const decision = value['decision'];
        if (typeof requestId !== 'string' || !isInteractiveDecision(decision)) {
            return {
                toast: {
                    type: 'warning',
                    content: '无效的审批操作参数',
                },
            };
        }

        const entry = this.pending.get(requestId);
        if (!entry) {
            return {
                toast: {
                    type: 'info',
                    content: '该权限请求已处理或已过期',
                },
            };
        }

        entry.settle(decision, decision);
        const meta = resolutionMeta(decision);
        const updatedCard = this.buildResolvedCard(entry.snapshot, decision);

        return {
            toast: {
                type: meta.toastType,
                content: meta.toastContent,
            },
            card: {
                type: 'raw',
                data: updatedCard.build(),
            },
        };
    }

    private async dispatchApprovalCard(
        turnContext: PermissionApprovalContext,
        card: CardBuilder,
    ): Promise<SendMessageResult | undefined> {
        const replyMessageId = turnContext.replyTarget?.messageId?.trim();
        if (replyMessageId) {
            try {
                const sent = await this.config.notification.replyCard(replyMessageId, card);
                this.recordApprovalCardBinding(
                    turnContext,
                    sent,
                    turnContext.replyTarget?.chatId?.trim(),
                    replyMessageId,
                );
                return sent;
            } catch (replyErr) {
                log.warn(
                    `Failed replying permission card to message ${replyMessageId}, trying chat fallback: ${String(replyErr)}`,
                );
            }
        }

        const target = this.resolveFallbackTarget(turnContext);
        if (!target) {
            return undefined;
        }
        const sent = await this.config.notification.sendCard(target, card);
        this.recordApprovalCardBinding(
            turnContext,
            sent,
            target.type === 'chat_id' ? target.id : undefined,
        );
        return sent;
    }

    private recordApprovalCardBinding(
        turnContext: PermissionApprovalContext,
        sent: SendMessageResult,
        fallbackChatId?: string,
        fallbackRootId?: string,
    ): void {
        const boundChatId =
            sent.chatId ?? fallbackChatId ?? turnContext.replyTarget?.chatId?.trim();
        if (!sent.messageId || !boundChatId || !this.config.store?.bindFeishuMessage) {
            return;
        }
        const rootId = sent.rootId ?? fallbackRootId;
        try {
            this.config.store.bindFeishuMessage({
                messageId: sent.messageId,
                ...(rootId !== undefined && { rootId }),
                ...(sent.threadId !== undefined && { threadId: sent.threadId }),
                chatId: boundChatId,
                chatType: 'group',
                bugId: turnContext.bugId,
            });
        } catch (bindErr) {
            log.debug(
                `Skipping Feishu binding update for permission card on bug ${turnContext.bugId}: ${String(bindErr)}`,
            );
        }
    }

    private patchTerminalCard(
        messageId: string,
        snapshot: CardRenderSnapshot,
        reason: 'timeout' | 'turn_timeout' | 'aborted',
    ): void {
        if (!messageId.trim() || !this.config.notification.patchCard) {
            return;
        }
        const updatedCard = this.buildResolvedCard(snapshot, reason);
        void this.config.notification
            .patchCard(messageId, updatedCard)
            .catch((patchErr: unknown) => {
                log.warn(
                    `Failed patching expired/aborted approval card ${messageId}: ${String(patchErr)}`,
                );
            });
    }

    private isAuthorizedOperator(event: CardActionEvent): boolean {
        if (event.senderRole === 'collaborator') {
            return false;
        }
        if (this.hasChatAllowlist) {
            const chatId = event.chatId?.trim();
            if (!chatId || !this.allowedChatIds.has(chatId)) {
                return false;
            }
        }
        if (!this.hasSenderAllowlist) {
            return true;
        }
        const userId = event.userId?.trim();
        if (userId && this.allowedUserIds.has(userId)) {
            return true;
        }
        const openId = event.openId?.trim();
        if (openId && this.allowedOpenIds.has(openId)) {
            return true;
        }
        return false;
    }

    private resolveFallbackTarget(turnContext: PermissionApprovalContext): ReceiverTarget | undefined {
        const directChatId = turnContext.replyTarget?.chatId?.trim();
        if (directChatId) {
            return { type: 'chat_id', id: directChatId };
        }

        const bindings = this.config.store?.listFeishuBindingsByBugId(turnContext.bugId) ?? [];
        const latestBinding = bindings[bindings.length - 1];
        if (latestBinding?.chatId) {
            return { type: 'chat_id', id: latestBinding.chatId };
        }

        const configuredTarget = resolveDefaultReceiverTarget(this.config);
        if (configuredTarget) {
            return configuredTarget;
        }

        return this.config.store?.getDefaultFeishuTarget?.();
    }

    private createBaseCard(
        snapshot: CardRenderSnapshot,
        color: CardColorTheme,
        tag: { text: string; color: CardHeaderTagColor },
    ): CardBuilder {
        const trimmedTitle = snapshot.bugTitle?.trim();
        const headerTitle = trimmedTitle
            ? `权限审批 · ${formatBugCardHeaderTitle(snapshot.bugId, trimmedTitle)}`
            : `Bug #${snapshot.bugId} 权限审批`;

        return this.config.notification
            .createCard()
            .setTitle(headerTitle, color)
            .addHeaderTag(tag.text, tag.color);
    }

    private formatOperationSummary(snapshot: CardRenderSnapshot): string {
        if (snapshot.toolKind === 'execute') {
            return snapshot.toolLabel
                ? `请求执行终端命令（${snapshot.toolLabel}）：`
                : '请求执行未命中白名单的命令：';
        }
        return snapshot.toolLabel
            ? `请求执行 ${snapshot.toolKind} 操作（${snapshot.toolLabel}）：`
            : `请求执行 ${snapshot.toolKind} 操作：`;
    }

    private buildPendingCard(snapshot: CardRenderSnapshot, requestId: string): CardBuilder {
        const card = this.createBaseCard(snapshot, 'orange', { text: '待确认', color: 'orange' });
        const summary = this.formatOperationSummary(snapshot);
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
            `请在 ${formatTimeoutLabel(this.approvalTimeoutMs)} 内确认，超时或中止将自动拒绝。`,
            'plain_text',
        );

        return card;
    }

    private buildResolvedCard(snapshot: CardRenderSnapshot, reason: ResolutionReason): CardBuilder {
        const meta = resolutionMeta(reason);
        const card = this.createBaseCard(snapshot, meta.color, {
            text: meta.tagText,
            color: meta.tagColor,
        });
        const headerLine = `${meta.statusLine}\n${this.formatOperationSummary(snapshot)}`;
        const bodyMarkdown = snapshot.inputPreview
            ? `${headerLine}\n\n${formatCommandCodeBlock(snapshot.inputPreview)}`
            : headerLine;
        card.addMarkdown(bodyMarkdown);

        return card;
    }
}
