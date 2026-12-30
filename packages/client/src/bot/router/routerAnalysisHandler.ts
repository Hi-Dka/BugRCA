import { type MessageEvent, type SendMessageResult } from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { type BugId } from '../../zentao';
import { type OpenSessionResult } from '../../session';
import {
    type FeishuRouterDelivery,
    isProductMismatchError,
    isSessionAbortedError,
} from './routerDelivery';
import { type FeishuRouterConfig } from '../types';

const log = logger.tag('FeishuRouter');

/**
 * Shared context passed to Feishu router handlers that open or force-open bug analysis sessions.
 */
export interface RouterOpenHandlerContext {
    config: FeishuRouterConfig;
    delivery: FeishuRouterDelivery;
    pendingOpenBugs: Set<number>;
    pendingMessageBugIds: Map<string, BugId>;
}

/**
 * Registers a bug as having an in-flight open operation and replies with an initial blue progress card.
 * Cleans up the pending tracking entries if sending the progress card fails, and maps the sent card message ID to `bugId` on success.
 *
 * @param ctx - Shared router open handler context containing delivery helpers and pending tracking maps.
 * @param event - Incoming Feishu message event that triggered the open command.
 * @param bugId - Target ZenTao bug ID being opened.
 * @param bugTitle - Optional known bug title to display in the progress card header.
 * @param markdown - Markdown body text shown inside the progress card.
 * @returns The `SendMessageResult` returned by the Feishu card reply call.
 */
export async function startPendingOpenProgress(
    ctx: RouterOpenHandlerContext,
    event: MessageEvent,
    bugId: BugId,
    bugTitle: string | undefined,
    markdown: string,
): Promise<SendMessageResult> {
    ctx.pendingOpenBugs.add(bugId);
    ctx.pendingMessageBugIds.set(event.messageId, bugId);
    let progressSent: SendMessageResult;
    try {
        progressSent = await ctx.delivery.replyWithBugCard(event.messageId, {
            bugId,
            color: 'blue',
            bugTitle,
            markdown,
        });
    } catch (err) {
        ctx.pendingOpenBugs.delete(bugId);
        ctx.pendingMessageBugIds.delete(event.messageId);
        throw err;
    }
    if (progressSent.messageId) {
        ctx.pendingMessageBugIds.set(progressSent.messageId, bugId);
    }
    return progressSent;
}

/**
 * Removes pending open-tracking entries for a bug and its associated incoming and progress card message IDs.
 *
 * @param ctx - Shared router open handler context containing the pending tracking sets and maps.
 * @param event - Incoming Feishu message event that initiated the open operation.
 * @param bugId - Target ZenTao bug ID to clear from `pendingOpenBugs`.
 * @param progressSent - Result of the progress card reply whose `messageId` is also cleared if present.
 */
export function clearPendingOpenProgress(
    ctx: RouterOpenHandlerContext,
    event: MessageEvent,
    bugId: BugId,
    progressSent: SendMessageResult,
): void {
    ctx.pendingOpenBugs.delete(bugId);
    ctx.pendingMessageBugIds.delete(event.messageId);
    if (progressSent.messageId) {
        ctx.pendingMessageBugIds.delete(progressSent.messageId);
    }
}

/**
 * Handles the Feishu `analysis` command by validating existing session state or enqueuing a background normal session open.
 * Immediately replies when the bug is already analyzing, active, force-locked, or closed; otherwise posts a progress card and updates it with skipped, reused, completed, aborted, product-mismatch, or error outcomes.
 *
 * @param ctx - Shared router open handler context containing config, delivery helpers, and pending trackers.
 * @param event - Incoming Feishu message event carrying the analysis command.
 * @param bugId - Target ZenTao bug ID to analyze.
 */
export async function handleAnalysisCommand(
    ctx: RouterOpenHandlerContext,
    event: MessageEvent,
    bugId: BugId,
): Promise<void> {
    const { config, delivery } = ctx;
    const session = config.store.getSession(bugId);

    if (session?.status === 'analyzing' || ctx.pendingOpenBugs.has(bugId)) {
        delivery.recordFeishuBinding(event, bugId);
        await delivery.replyWithBugCard(
            event.messageId,
            {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: `Bug #${bugId} 正在分析中，请稍候完成后再查看结果或发起对话。`,
            },
            session ? delivery.outboundBindingContext(event) : undefined,
        );
        return;
    }

    if (session?.status === 'active' || session?.status === 'force') {
        delivery.recordFeishuBinding(event, bugId);
        await delivery.replyWithBugCard(
            event.messageId,
            delivery.bugCardBuilder.buildAlreadyAnalyzedCardOptions(session),
            delivery.outboundBindingContext(event),
        );
        return;
    }

    if (session?.status === 'closed' || session?.status === 'force_closed') {
        delivery.recordFeishuBinding(event, bugId);
        await delivery.replyWithBugCard(
            event.messageId,
            delivery.bugCardBuilder.buildClosedCardOptions(
                session,
                `该 Bug 会话已关闭，默认不重新开启分析。如需强行重新分析，请发送 @机器人 ${bugId} force。`,
            ),
            delivery.outboundBindingContext(event),
        );
        return;
    }

    const progressSent = await startPendingOpenProgress(
        ctx,
        event,
        bugId,
        session?.title,
        '已收到分析指令，正在核对禅道状态并准备分析，请稍候...',
    );

    delivery.enqueueBackground(event, async () => {
        const replyTarget = { messageId: event.messageId, chatId: event.chatId };
        const outboundCtx = delivery.outboundBindingContext(event);
        let outcome: OpenSessionResult;
        try {
            outcome = await config.sessionManager.openSession(bugId, {
                source: 'feishu',
                mode: 'normal',
                skipIfZenTaoTerminal: true,
                replyTarget,
                onClaimed: () => {
                    delivery.recordFeishuBinding(event, bugId);
                    delivery.recordOutboundBinding(bugId, progressSent, outboundCtx);
                },
            });
        } catch (err) {
            if (isSessionAbortedError(err)) {
                log.info(`Analysis aborted for bug ${bugId}`);
                await delivery.patchProgressCard(progressSent.messageId, {
                    bugId,
                    color: 'grey',
                    bugTitle: session?.title,
                    headerTags: [{ text: '已中止', color: 'neutral' }],
                    markdown: '⏹️ 已收到关闭指令，本次分析已中止。',
                });
                return;
            }
            if (isProductMismatchError(err)) {
                log.warn(`Rejected out-of-scope bug ${bugId} on analysis: ${err.message}`);
                await delivery.replyProductMismatchRejection(
                    event,
                    bugId,
                    err,
                    progressSent.messageId,
                );
                return;
            }
            const message = err instanceof Error ? err.message : String(err);
            const latestSession = config.store.getSession(bugId);
            if (latestSession) {
                delivery.recordFeishuBinding(event, bugId);
                delivery.recordOutboundBinding(bugId, progressSent, outboundCtx);
            }
            await delivery.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'red',
                    bugTitle: latestSession?.title ?? session?.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `分析失败：${message}`,
                    footerNote: `可发送 @机器人 ${bugId} analysis 重试，或 @机器人 ${bugId} force 强制重新分析`,
                },
                latestSession ? outboundCtx : undefined,
            );
            await delivery.patchProgressCard(progressSent.messageId, {
                bugId,
                color: 'red',
                bugTitle: latestSession?.title ?? session?.title,
                headerTags: [{ text: '失败', color: 'red' }],
                markdown: '❌ 分析失败，详情与重试方式见下方卡片。',
            });
            return;
        } finally {
            clearPendingOpenProgress(ctx, event, bugId, progressSent);
        }

        if (outcome.action === 'skipped_terminal') {
            const detail = outcome.zentaoDetail.bug;
            await delivery.replyWithBugCard(event.messageId, {
                bugId,
                color: 'grey',
                bugTitle: detail.title,
                headerTags: [{ text: '已跳过', color: 'neutral' }],
                markdown: `该 Bug 在禅道中已处于 ${detail.status} 状态，无需进入分析步骤（未写入本地会话数据库）。如需强制分析，可发送 @机器人 ${bugId} force。`,
            });
            await delivery.patchProgressCard(progressSent.messageId, {
                bugId,
                color: 'grey',
                bugTitle: detail.title,
                headerTags: [{ text: '已跳过', color: 'neutral' }],
                markdown: '⏭️ 该 Bug 在禅道处于终态，已跳过分析（详情见下方卡片）。',
            });
            return;
        }

        if (outcome.action === 'reused') {
            delivery.recordFeishuBinding(event, bugId);
            delivery.recordOutboundBinding(bugId, progressSent, outboundCtx);
            await delivery.replyWithBugCard(
                event.messageId,
                delivery.bugCardBuilder.buildReusedSessionCardOptions(outcome.session),
                outboundCtx,
            );
            await delivery.patchProgressCard(progressSent.messageId, {
                bugId,
                color: 'green',
                bugTitle: outcome.session.title,
                headerTags: [{ text: '已复用', color: 'green' }],
                bugLogDir: outcome.session.bugLogDir,
                markdown: '✅ 已复用当前活跃会话，请查看下方卡片。',
            });
            return;
        }

        delivery.recordFeishuBinding(event, bugId);
        delivery.recordOutboundBinding(bugId, progressSent, outboundCtx);
        await delivery.replyOpenCompletionCard(event.messageId, outcome, 'normal', event);
        await delivery.patchProgressCard(progressSent.messageId, {
            bugId,
            color: 'green',
            bugTitle: outcome.session.title,
            headerTags: [{ text: '已完成', color: 'green' }],
            bugLogDir: outcome.session.bugLogDir,
            markdown: '✅ 分析已完成，请查看下方最新报告卡片。',
        });
    });
}
