import { randomUUID } from 'node:crypto';
import {
    type PermissionDecision,
    type PermissionRequestContext,
    type PermissionRequestHandler,
} from '../../agent';
import { type CardActionEvent } from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { SessionError } from '../../session';
import { type PermissionApprovalContext } from '../../session';
import {
    buildPendingPermissionCard,
    buildResolvedPermissionCard,
    formatPermissionInputPreview,
    permissionResolutionMeta,
    resolvePermissionToolLabel,
} from './permissionCards';
import {
    dispatchPermissionApprovalCard,
    patchTerminalPermissionCard,
} from './permissionDispatch';
import {
    type CardRenderSnapshot,
    type FeishuPermissionCoordinatorConfig,
    type FeishuPermissionNotificationAdapter,
    type FeishuPermissionStore,
    PERMISSION_ACTION_KIND,
    type PendingApprovalEntry,
    type ResolutionReason,
    isInteractiveDecision,
    isTurnTimeoutAbortReason,
} from './permissionTypes';

export type {
    FeishuPermissionCoordinatorConfig,
    FeishuPermissionNotificationAdapter,
    FeishuPermissionStore,
};

const log = logger.tag('FeishuPermission');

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

    /**
     * Creates a `FeishuPermissionCoordinator`, validates `approvalTimeoutMs`, and initializes chat and sender allowlists.
     * Throws a validation {@link SessionError} if `approvalTimeoutMs` is not a positive finite number.
     *
     * @param config - Coordinator configuration including notification adapter, timeout, fallback decision, and optional allowlists.
     */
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

            const inputPreview = formatPermissionInputPreview(permContext);
            const toolLabel = resolvePermissionToolLabel(permContext, inputPreview);
            const snapshot: CardRenderSnapshot = {
                bugId: turnContext.bugId,
                ...(bugTitle !== undefined && { bugTitle }),
                toolKind: permContext.kind ?? 'unknown',
                ...(toolLabel !== undefined && { toolLabel }),
                ...(inputPreview !== undefined && { inputPreview }),
                allowAlwaysOffered,
            };

            const requestId = randomUUID();
            const card = buildPendingPermissionCard(
                () => this.config.notification.createCard(),
                snapshot,
                requestId,
                this.approvalTimeoutMs,
            );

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

                        if (
                            reason === 'timeout' ||
                            reason === 'turn_timeout' ||
                            reason === 'aborted'
                        ) {
                            if (entry.sentMessageId.trim().length > 0) {
                                patchTerminalPermissionCard(
                                    this.config,
                                    entry.sentMessageId,
                                    snapshot,
                                    reason,
                                );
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

                void dispatchPermissionApprovalCard(this.config, turnContext, card)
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
                            patchTerminalPermissionCard(
                                this.config,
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
        const meta = permissionResolutionMeta(decision);
        const updatedCard = buildResolvedPermissionCard(
            () => this.config.notification.createCard(),
            entry.snapshot,
            decision,
        );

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

    /**
     * Checks whether the card action operator is allowed to approve or reject permission requests based on role, chat allowlist, and sender allowlist.
     *
     * @param event - Inbound Feishu card action event.
     * @returns `true` if the operator is authorized to act on permission cards; otherwise `false`.
     */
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
}
