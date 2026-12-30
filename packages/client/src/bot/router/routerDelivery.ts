import { type SessionUpdate } from '../../agent';
import {
    type CardBuilder,
    type MessageEvent,
    type ReceiverTarget,
    type SendMessageResult,
    resolveDefaultReceiverTarget,
} from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { type BugId, toBugId } from '../../zentao';
import { type ReportFileChange } from '../../session';
import { SessionError } from '../../session';
import { type BugSessionRecord } from '../../session';
import { type FeishuBugCardBuilder } from '../cards';
import { type BugCardOptions } from '../cards';
import { type FeishuRouterConfig } from '../types';

const log = logger.tag('FeishuRouter');

/**
 * Chat and thread metadata used to bind an outbound Feishu card message back to a bug session.
 */
export interface OutboundBindingContext {
    chatId?: string | undefined;
    chatType?: MessageEvent['chatType'] | undefined;
    rootId?: string | undefined;
    threadId?: string | undefined;
}

/**
 * Checks whether an unknown error is a `SessionError` with kind `'aborted'`.
 *
 * @param err - Caught error value to inspect.
 * @returns `true` if `err` is an aborted `SessionError`; otherwise `false`.
 */
export function isSessionAbortedError(err: unknown): boolean {
    return err instanceof SessionError && err.kind === 'aborted';
}

/**
 * Checks whether an unknown error is a `SessionError` with kind `'product_mismatch'`.
 *
 * @param err - Caught error value to inspect.
 * @returns `true` if `err` is a product-mismatch `SessionError`; otherwise `false`.
 */
export function isProductMismatchError(err: unknown): err is SessionError {
    return err instanceof SessionError && err.kind === 'product_mismatch';
}

/**
 * Handles Feishu card delivery (reply/fallback/patch/proactive), message-to-bug binding
 * persistence, and tracked background task execution for {@link FeishuRouter}.
 */
export class FeishuRouterDelivery {
    private readonly backgroundTasks = new Set<Promise<void>>();

    /**
     * Creates a `FeishuRouterDelivery` instance bound to the router configuration and card builder.
     *
     * @param config - Feishu router configuration providing notification, store, and error hook dependencies.
     * @param bugCardBuilder - Builder used to construct bug-specific Feishu cards.
     */
    constructor(
        private readonly config: FeishuRouterConfig,
        readonly bugCardBuilder: FeishuBugCardBuilder,
    ) {}

    /**
     * Waits until all currently tracked background router tasks have settled, including tasks enqueued while waiting.
     */
    async waitForIdle(): Promise<void> {
        while (this.backgroundTasks.size > 0) {
            await Promise.allSettled([...this.backgroundTasks]);
        }
    }

    /**
     * Launches an asynchronous background task tracked by `backgroundTasks` and forwards unhandled errors to `config.onBackgroundError`.
     *
     * @param event - Incoming Feishu message event associated with the background work.
     * @param work - Async callback to execute in the background.
     */
    enqueueBackground(event: MessageEvent, work: () => Promise<void>): void {
        const task = (async () => {
            try {
                await work();
            } catch (err) {
                log.error(
                    `Unhandled FeishuRouter background error for message ${event.messageId}: ${String(err)}`,
                );
                try {
                    await this.config.onBackgroundError?.(err, event);
                } catch (hookErr) {
                    log.warn(
                        `FeishuRouter onBackgroundError handler failed for message ${event.messageId}: ${String(hookErr)}`,
                    );
                }
            }
        })();

        this.backgroundTasks.add(task);
        void task.finally(() => {
            this.backgroundTasks.delete(task);
        });
    }

    /**
     * Extracts outbound binding metadata (`chatId`, `chatType`, `rootId`, and optional `threadId`) from an incoming message event.
     *
     * @param event - Incoming Feishu message event.
     * @returns Binding context with `rootId` defaulting to `event.messageId` when absent.
     */
    outboundBindingContext(event: MessageEvent): {
        chatId: string;
        chatType: MessageEvent['chatType'];
        rootId: string;
        threadId?: string | undefined;
    } {
        return {
            chatId: event.chatId,
            chatType: event.chatType,
            rootId: event.rootId ?? event.messageId,
            ...(event.threadId !== undefined && { threadId: event.threadId }),
        };
    }

    /**
     * Persists a Feishu message-to-bug binding for an outbound card message when the store supports bindings and a chat ID is available.
     * Swallows persistence errors and logs them at debug level so card delivery is not disrupted.
     *
     * @param bugId - Bug ID to associate with the sent message.
     * @param sent - Result returned by the notification adapter, or `undefined` if nothing was sent.
     * @param context - Optional fallback chat, root, and thread metadata when omitted from `sent`.
     */
    recordOutboundBinding(
        bugId: BugId,
        sent: SendMessageResult | undefined,
        context?: OutboundBindingContext,
    ): void {
        if (!sent?.messageId || !this.config.store.bindFeishuMessage) {
            return;
        }
        const boundChatId = sent.chatId ?? context?.chatId?.trim();
        if (!boundChatId) {
            return;
        }
        const rootId = sent.rootId ?? context?.rootId;
        const threadId = sent.threadId ?? context?.threadId;
        try {
            this.config.store.bindFeishuMessage({
                messageId: sent.messageId,
                ...(rootId !== undefined && { rootId }),
                ...(threadId !== undefined && { threadId }),
                chatId: boundChatId,
                chatType: context?.chatType ?? 'group',
                bugId,
            });
        } catch (err) {
            log.debug(`Skipping Feishu outbound binding update for bug ${bugId}: ${String(err)}`);
        }
    }

    /**
     * Persists a Feishu message-to-bug binding for an incoming message event when the store supports bindings.
     * Swallows persistence errors and logs them at debug level.
     *
     * @param event - Incoming Feishu message event to bind.
     * @param bugId - Bug ID to associate with the message.
     */
    recordFeishuBinding(event: MessageEvent, bugId: BugId): void {
        if (!this.config.store.bindFeishuMessage) {
            return;
        }
        try {
            this.config.store.bindFeishuMessage({
                messageId: event.messageId,
                ...(event.rootId !== undefined && { rootId: event.rootId }),
                ...(event.threadId !== undefined && { threadId: event.threadId }),
                chatId: event.chatId,
                chatType: event.chatType,
                bugId,
            });
        } catch (err) {
            log.debug(`Skipping Feishu binding update for bug ${bugId}: ${String(err)}`);
        }
    }

    /**
     * Resolves the most recently bound Feishu `chatId` for a bug from the session store.
     *
     * @param bugId - Target ZenTao bug ID.
     * @returns The latest bound `chatId`, or `undefined` if no binding exists.
     */
    resolveBindingChatId(bugId: BugId): string | undefined {
        const bindings = this.config.store.listFeishuBindingsByBugId?.(bugId) ?? [];
        return bindings[bindings.length - 1]?.chatId;
    }

    /**
     * Replies with a card to `messageId`, falling back to a direct `sendCard` to `chatId` if replying fails or `messageId` is omitted.
     * Records an outbound message-to-bug binding whenever `bugId` is provided and a card is sent.
     *
     * @param messageId - Optional Feishu message ID to reply to directly.
     * @param chatId - Fallback chat ID used for direct `sendCard` delivery.
     * @param bugId - Optional bug ID to bind to the sent card message.
     * @param card - Card builder payload to send.
     * @param outboundContext - Optional binding metadata applied when recording the outbound binding.
     * @returns The `SendMessageResult` from whichever delivery path succeeded, or `undefined` if neither path was available.
     */
    async sendCardWithFallback(
        messageId: string | undefined,
        chatId: string,
        bugId: BugId | undefined,
        card: CardBuilder,
        outboundContext?: OutboundBindingContext,
    ): Promise<SendMessageResult | undefined> {
        if (messageId) {
            try {
                const sent = await this.config.notification.replyCard(messageId, card);
                if (bugId !== undefined) {
                    this.recordOutboundBinding(
                        bugId,
                        sent,
                        outboundContext ?? {
                            ...(chatId.length > 0 && { chatId }),
                            rootId: messageId,
                        },
                    );
                }
                return sent;
            } catch (err) {
                if (!chatId || !this.config.notification.sendCard) {
                    throw err;
                }
                log.warn(
                    `replyCard failed for message ${messageId}; falling back to direct sendCard: ${String(err)}`,
                );
            }
        }
        if (chatId && this.config.notification.sendCard) {
            const sent = await this.config.notification.sendCard(
                { type: 'chat_id', id: chatId },
                card,
            );
            if (bugId !== undefined) {
                this.recordOutboundBinding(bugId, sent, {
                    ...(outboundContext ?? {}),
                    chatId,
                });
            }
            return sent;
        }
        return undefined;
    }

    /**
     * Builds a bug card from `options` and replies to `messageId`, optionally recording an outbound binding.
     *
     * @param messageId - Feishu message ID to reply to.
     * @param options - Options used to construct the bug card.
     * @param bindingContext - Optional outbound binding context; when provided, the sent message is bound to `options.bugId`.
     * @returns The `SendMessageResult` returned by `notification.replyCard`.
     */
    async replyWithBugCard(
        messageId: string,
        options: BugCardOptions,
        bindingContext?: OutboundBindingContext,
    ): Promise<SendMessageResult> {
        const sent = await this.config.notification.replyCard(
            messageId,
            this.bugCardBuilder.createBugCard(options),
        );
        if (bindingContext) {
            this.recordOutboundBinding(toBugId(options.bugId, 'bugId'), sent, bindingContext);
        }
        return sent;
    }

    /**
     * Builds and delivers the open-completion report card for a normal or force-opened bug session.
     *
     * @param messageId - Feishu message ID to reply to.
     * @param outcome - Session open result containing the session record and optional prompt/report details.
     * @param mode - Open mode (`'normal'` or `'force'`) controlling card styling and copy.
     * @param sourceEvent - Optional originating message event used for fallback chat ID and outbound binding context.
     */
    async replyOpenCompletionCard(
        messageId: string,
        outcome: {
            session: BugSessionRecord;
            promptResult?:
                | {
                      text: string;
                      stopReason: string;
                      updates?: readonly SessionUpdate[] | undefined;
                  }
                | undefined;
            reportChange?: ReportFileChange | undefined;
            reportMarkdown?: string | undefined;
        },
        mode: 'normal' | 'force',
        sourceEvent?: MessageEvent,
    ): Promise<void> {
        await this.sendCardWithFallback(
            messageId,
            sourceEvent?.chatId ?? '',
            outcome.session.bugId,
            this.bugCardBuilder.buildOpenCompletionCard(outcome, mode),
            sourceEvent ? this.outboundBindingContext(sourceEvent) : undefined,
        );
    }

    /**
     * Patches an existing progress card message in place when `messageId` is non-empty and the adapter supports `patchCard`.
     * Swallows patch failures and logs them at debug level.
     *
     * @param messageId - Feishu message ID of the progress card to update.
     * @param options - Bug card options used to build the replacement card.
     */
    async patchProgressCard(messageId: string, options: BugCardOptions): Promise<void> {
        if (!messageId.trim() || typeof this.config.notification.patchCard !== 'function') {
            return;
        }
        try {
            await this.config.notification.patchCard(
                messageId,
                this.bugCardBuilder.createBugCard(options),
            );
        } catch (err) {
            log.debug(`Skipping progress card patch for message ${messageId}: ${String(err)}`);
        }
    }

    /**
     * Sends a proactive bug card to the resolved Feishu destination for `bugId` and records an outbound binding when sent to a chat.
     * Skips delivery with a log message if the notification adapter lacks `sendCard` or no destination can be resolved.
     *
     * @param bugId - Target ZenTao bug ID.
     * @param card - Card builder payload to send proactively.
     */
    async sendProactiveBugCard(bugId: BugId, card: CardBuilder): Promise<void> {
        if (!this.config.notification.sendCard) {
            log.debug(`Skipping proactive card for bug ${bugId}: adapter has no sendCard`);
            return;
        }
        const target = this.resolveProactiveTarget(bugId);
        if (!target) {
            log.warn(
                `No Feishu destination available for proactive poller card on bug ${bugId}; configure feishu.defaultChatId`,
            );
            return;
        }
        const sent = await this.config.notification.sendCard(target, card);
        this.recordOutboundBinding(bugId, sent, {
            ...(target.type === 'chat_id' && { chatId: target.id }),
        });
    }

    /**
     * Replies with an orange permission-denied card when a collaborator attempts an admin-only router command.
     *
     * @param event - Incoming Feishu message event from the unauthorized user.
     * @param action - Human-readable name of the denied action.
     * @param bugId - Optional bug ID to include in the suggested read-only command hint.
     */
    async replyRoleDeniedCard(
        event: MessageEvent,
        action: string,
        bugId?: BugId,
    ): Promise<void> {
        const bugHint =
            bugId !== undefined
                ? `可发送 @机器人 ${bugId} status 查看进度，或在已有会话中直接发送追问问题。`
                : '可发送 @机器人 status、@机器人 list 或针对已有 Bug 卡片追问与查询状态。';
        const card = this.config.notification
            .createCard()
            .setTitle('权限不足（仅群项目管理员可执行）', 'orange')
            .setIcon('warning_outlined', 'orange')
            .addHeaderTag('无权限', 'orange')
            .setWidthMode('default')
            .addMarkdown(`当前你的群内角色为协作者，不能执行 ${action} 操作。\n${bugHint}`);
        await this.sendCardWithFallback(event.messageId, event.chatId, undefined, card);
    }

    /**
     * Replies with an orange rejection card when a bug belongs to a ZenTao product outside the configured allowlist, and optionally patches the progress card.
     *
     * @param event - Incoming Feishu message event that requested the bug.
     * @param bugId - Rejected ZenTao bug ID.
     * @param err - Product-mismatch `SessionError` carrying bug product, title, and allowed product IDs.
     * @param progressMessageId - Optional progress card message ID to patch with the intercepted status.
     */
    async replyProductMismatchRejection(
        event: MessageEvent,
        bugId: BugId,
        err: SessionError,
        progressMessageId?: string,
    ): Promise<void> {
        const actualProduct =
            err.bugProductId !== undefined ? `产品 #${err.bugProductId}` : '未知产品';
        const allowedList = (err.allowedProductIds ?? []).map((id) => `#${id}`).join('、');
        await this.replyWithBugCard(event.messageId, {
            bugId,
            color: 'orange',
            icon: 'warning_outlined',
            widthMode: 'default',
            bugTitle: err.bugTitle,
            headerTags: [{ text: '已拦截', color: 'orange' }],
            markdown: `该 Bug 属于 ${actualProduct}，不在当前实例配置的产品范围（${allowedList || '未配置'}）内，已拒绝进入分析（未写入本地会话数据库）。`,
        });
        if (progressMessageId) {
            await this.patchProgressCard(progressMessageId, {
                bugId,
                color: 'orange',
                icon: 'warning_outlined',
                widthMode: 'default',
                bugTitle: err.bugTitle,
                headerTags: [{ text: '已拦截', color: 'orange' }],
                markdown: '该 Bug 不属于当前实例配置的产品范围，已拦截（详情见下方卡片）。',
            });
        }
    }

    /**
     * Replies with a red error card summarizing a command failure, formatted as a bug card when `bugId` is provided.
     *
     * @param event - Incoming Feishu message event that failed.
     * @param title - Error heading shown in the card title or body prefix.
     * @param err - Caught error value whose message is displayed.
     * @param bugId - Optional bug ID to render a bug-scoped error card instead of a generic card.
     */
    async replyCommandErrorCard(
        event: MessageEvent,
        title: string,
        err: unknown,
        bugId?: BugId,
    ): Promise<void> {
        const message = err instanceof Error ? err.message : String(err);
        if (bugId !== undefined) {
            await this.sendCardWithFallback(
                event.messageId,
                event.chatId,
                undefined,
                this.bugCardBuilder.createBugCard({
                    bugId,
                    color: 'red',
                    icon: 'warning_outlined',
                    widthMode: 'default',
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `${title}：${message}`,
                }),
            );
            return;
        }

        const errCard = this.config.notification
            .createCard()
            .setTitle(title, 'red')
            .setIcon('warning_outlined', 'red')
            .addHeaderTag('失败', 'red')
            .setWidthMode('default')
            .addMarkdown(`处理命令时发生错误：${message}`);
        await this.sendCardWithFallback(event.messageId, event.chatId, undefined, errCard);
    }

    /**
     * Resolves the proactive delivery target for a bug by checking its latest chat binding, configured default target, and store default target in order.
     *
     * @param bugId - Target ZenTao bug ID.
     * @returns The resolved `ReceiverTarget`, or `undefined` if no target is configured or bound.
     */
    private resolveProactiveTarget(bugId: BugId): ReceiverTarget | undefined {
        const bindings = this.config.store.listFeishuBindingsByBugId?.(bugId) ?? [];
        const latestBinding = bindings[bindings.length - 1];
        if (latestBinding?.chatId) {
            return { type: 'chat_id', id: latestBinding.chatId };
        }
        const configured = resolveDefaultReceiverTarget(this.config);
        if (configured) {
            return configured;
        }
        return this.config.store.getDefaultFeishuTarget?.();
    }
}
