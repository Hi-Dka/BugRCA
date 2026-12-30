import { type MessageEvent } from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { type BugId } from '../../zentao';
import { type ActiveOpenSessionResult } from '../../session';
import {
    type RouterOpenHandlerContext,
    clearPendingOpenProgress,
    startPendingOpenProgress,
} from './routerAnalysisHandler';
import { isProductMismatchError, isSessionAbortedError } from './routerDelivery';

const log = logger.tag('FeishuRouter');

/**
 * Handles the Feishu `force` command by rejecting in-flight analyses, acknowledging already-locked sessions, promoting active sessions in place, or force-opening closed/new sessions in the background.
 * Updates progress and completion cards for promoted, reused, newly analyzed, aborted, product-mismatch, and error outcomes.
 *
 * @param ctx - Shared router open handler context containing config, delivery helpers, and pending trackers.
 * @param event - Incoming Feishu message event carrying the force command.
 * @param bugId - Target ZenTao bug ID to force-open or lock.
 */
export async function handleForceCommand(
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
                color: 'red',
                bugTitle: session?.title,
                headerTags: [{ text: '分析中', color: 'blue' }],
                markdown: `Bug #${bugId} 当前正在初始分析中，禁止执行 force 强制开启。请等待分析完成，或发送 @机器人 ${bugId} close 强行中断。`,
            },
            session ? delivery.outboundBindingContext(event) : undefined,
        );
        return;
    }

    if (session?.status === 'force') {
        delivery.recordFeishuBinding(event, bugId);
        await delivery.replyWithBugCard(
            event.messageId,
            {
                bugId,
                color: 'green',
                bugTitle: session.title,
                headerTags: [{ text: '已锁定', color: 'orange' }],
                bugLogDir: session.bugLogDir,
                markdown: `已处于强制锁定状态，不会随禅道变更自动关闭；可直接发送 @机器人 ${bugId} 你的问题 继续追问，或发送 @机器人 ${bugId} close 关闭。`,
            },
            delivery.outboundBindingContext(event),
        );
        return;
    }

    if (session?.status === 'active') {
        delivery.enqueueBackground(event, async () => {
            const replyTarget = { messageId: event.messageId, chatId: event.chatId };
            const outboundCtx = delivery.outboundBindingContext(event);
            try {
                const outcome = await config.sessionManager.forceOpenSession(bugId, {
                    source: 'feishu',
                    replyTarget,
                });
                delivery.recordFeishuBinding(event, bugId);
                if (outcome.action === 'promoted') {
                    await delivery.replyWithBugCard(
                        event.messageId,
                        {
                            bugId,
                            color: 'green',
                            bugTitle: outcome.session.title,
                            headerTags: [{ text: '已锁定', color: 'orange' }],
                            bugLogDir: outcome.session.bugLogDir,
                            markdown: `已将 Bug #${bugId} 原地锁定（保留现有工作区与上下文），后续不会因禅道状态变化自动关闭，需发送 @机器人 ${bugId} close 才会关闭。`,
                        },
                        outboundCtx,
                    );
                    return;
                }
                if (outcome.action === 'reused') {
                    await delivery.replyWithBugCard(
                        event.messageId,
                        delivery.bugCardBuilder.buildReusedSessionCardOptions(outcome.session),
                        outboundCtx,
                    );
                    return;
                }
                await delivery.replyOpenCompletionCard(event.messageId, outcome, 'force', event);
            } catch (err) {
                if (isSessionAbortedError(err)) {
                    log.info(`Force-open aborted for bug ${bugId}`);
                    return;
                }
                if (isProductMismatchError(err)) {
                    log.warn(`Rejected out-of-scope bug ${bugId} on force promote: ${err.message}`);
                    await delivery.replyProductMismatchRejection(event, bugId, err);
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                const latestSession = config.store.getSession(bugId);
                await delivery.replyWithBugCard(
                    event.messageId,
                    {
                        bugId,
                        color: 'red',
                        bugTitle: latestSession?.title ?? session.title,
                        headerTags: [{ text: '失败', color: 'red' }],
                        markdown: `强制锁定失败：${message}`,
                    },
                    latestSession ? outboundCtx : undefined,
                );
            }
        });
        return;
    }

    const progressSent = await startPendingOpenProgress(
        ctx,
        event,
        bugId,
        session?.title,
        '已收到强制分析指令（force），正在绕过终态拦截并拉起分析，请稍候...',
    );

    delivery.enqueueBackground(event, async () => {
        const replyTarget = { messageId: event.messageId, chatId: event.chatId };
        const outboundCtx = delivery.outboundBindingContext(event);
        let outcome: ActiveOpenSessionResult;
        try {
            outcome = await config.sessionManager.forceOpenSession(bugId, {
                source: 'feishu',
                replyTarget,
                onClaimed: () => {
                    delivery.recordFeishuBinding(event, bugId);
                    delivery.recordOutboundBinding(bugId, progressSent, outboundCtx);
                },
            });
        } catch (err) {
            if (isSessionAbortedError(err)) {
                log.info(`Force-open aborted for bug ${bugId}`);
                await delivery.patchProgressCard(progressSent.messageId, {
                    bugId,
                    color: 'grey',
                    bugTitle: session?.title,
                    headerTags: [{ text: '已中止', color: 'neutral' }],
                    markdown: '⏹️ 已收到关闭指令，本次强制分析已中止。',
                });
                return;
            }
            if (isProductMismatchError(err)) {
                log.warn(`Rejected out-of-scope bug ${bugId} on force open: ${err.message}`);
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
                    markdown: `强制分析失败：${message}`,
                },
                latestSession ? outboundCtx : undefined,
            );
            await delivery.patchProgressCard(progressSent.messageId, {
                bugId,
                color: 'red',
                bugTitle: latestSession?.title ?? session?.title,
                headerTags: [{ text: '失败', color: 'red' }],
                markdown: '❌ 强制分析失败，详情见下方卡片。',
            });
            return;
        } finally {
            clearPendingOpenProgress(ctx, event, bugId, progressSent);
        }

        if (outcome.action === 'promoted') {
            delivery.recordFeishuBinding(event, bugId);
            delivery.recordOutboundBinding(bugId, progressSent, outboundCtx);
            await delivery.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'green',
                    bugTitle: outcome.session.title,
                    headerTags: [{ text: '已锁定', color: 'orange' }],
                    bugLogDir: outcome.session.bugLogDir,
                    markdown: `已将 Bug #${bugId} 锁定，后续需发送 @机器人 ${bugId} close 才会关闭。`,
                },
                outboundCtx,
            );
            await delivery.patchProgressCard(progressSent.messageId, {
                bugId,
                color: 'green',
                bugTitle: outcome.session.title,
                headerTags: [{ text: '已锁定', color: 'orange' }],
                bugLogDir: outcome.session.bugLogDir,
                markdown: '🔒 已锁定当前会话，详情见下方卡片。',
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
                markdown: '✅ 已复用当前会话，请查看下方卡片。',
            });
            return;
        }

        delivery.recordFeishuBinding(event, bugId);
        delivery.recordOutboundBinding(bugId, progressSent, outboundCtx);
        await delivery.replyOpenCompletionCard(event.messageId, outcome, 'force', event);
        await delivery.patchProgressCard(progressSent.messageId, {
            bugId,
            color: 'green',
            bugTitle: outcome.session.title,
            headerTags: [{ text: '已锁定', color: 'orange' }],
            bugLogDir: outcome.session.bugLogDir,
            markdown: '✅ 强制分析已完成并锁定，请查看下方最新报告卡片。',
        });
    });
}
