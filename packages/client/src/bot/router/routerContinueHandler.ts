import { type CardActionEvent, type MessageEvent } from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { toBugId } from '../../zentao';
import { buildResumePromptFromTemplate } from '../../session';
import { type FeishuRouterDelivery, isSessionAbortedError } from './routerDelivery';
import { type FeishuRouterConfig } from '../types';

const log = logger.tag('FeishuRouter');

/**
 * Shared context passed to the Feishu card-action handler that resumes an interrupted analysis or follow-up turn.
 */
export interface RouterContinueHandlerContext {
    config: FeishuRouterConfig;
    delivery: FeishuRouterDelivery;
    pendingOpenBugs: Set<number>;
    pendingContinueBugs: Set<number>;
}

/**
 * Handles a Feishu card "continue" button callback by validating the target session and enqueuing a background resume prompt.
 * Returns a warning or info toast when the bug ID is invalid, the session is not active/force, or an open/continue operation is already pending; otherwise returns a progress card payload immediately and sends the final turn card asynchronously.
 *
 * @param ctx - Shared continue handler context with config, delivery helpers, and pending bug sets.
 * @param event - Incoming Feishu card action callback event.
 * @param value - Action payload dictionary containing `bugId` and optional `mode`.
 * @returns A Feishu card callback response object containing a `toast` and, when started, an updated raw `card`.
 */
export function handleContinueAction(
    ctx: RouterContinueHandlerContext,
    event: CardActionEvent,
    value: Record<string, unknown>,
): Record<string, unknown> {
    const { config, delivery, pendingOpenBugs, pendingContinueBugs } = ctx;
    const rawBugId = value['bugId'];
    if (typeof rawBugId !== 'number' || !Number.isInteger(rawBugId) || rawBugId <= 0) {
        return {
            toast: {
                type: 'warning',
                content: '无效的 Bug 编号',
            },
        };
    }

    const bugId = toBugId(rawBugId, 'bugId');
    const session = config.store.getSession(bugId);
    if (!session || (session.status !== 'active' && session.status !== 'force')) {
        return {
            toast: {
                type: 'warning',
                content: '当前会话状态不可继续，请发送指令重试',
            },
        };
    }

    const rawMode = value['mode'];
    const continueMode: 'resume_analysis' | 'resume_followup' =
        rawMode === 'resume_followup'
            ? 'resume_followup'
            : rawMode === 'resume_analysis'
              ? 'resume_analysis'
              : session.initialStopReason !== undefined && session.initialStopReason !== 'end_turn'
                ? 'resume_analysis'
                : 'resume_followup';
    const isFollowupResume = continueMode === 'resume_followup';
    const actionLabel = isFollowupResume ? '继续回答' : '继续分析';
    const resumePrompt = buildResumePromptFromTemplate(config.promptTemplates, continueMode, {
        bugId,
        title: session.title,
        bugLogDir: session.bugLogDir,
    });

    if (pendingOpenBugs.has(bugId) || pendingContinueBugs.has(bugId)) {
        return {
            toast: {
                type: 'info',
                content: `正在${actionLabel}中，请稍候...`,
            },
        };
    }

    pendingContinueBugs.add(bugId);
    const progressCard = delivery.bugCardBuilder.createBugCard({
        bugId,
        color: 'blue',
        bugTitle: session.title,
        headerTags: [{ text: isFollowupResume ? '回答中' : '分析中', color: 'blue' }],
        bugLogDir: session.bugLogDir,
        markdown: `正在后台${actionLabel}，请稍候...`,
    });

    const syntheticEvent: MessageEvent = {
        messageId: event.messageId ?? `card_continue_${bugId}`,
        chatId: event.chatId ?? delivery.resolveBindingChatId(bugId) ?? '',
        chatType: 'group',
        messageType: 'text',
        content: '',
        raw: event.raw,
    };

    delivery.enqueueBackground(syntheticEvent, async () => {
        try {
            const replyTarget = {
                ...(event.messageId !== undefined && { messageId: event.messageId }),
                ...(syntheticEvent.chatId.length > 0 && { chatId: syntheticEvent.chatId }),
            };
            const turn = await config.sessionManager.promptSession(bugId, resumePrompt, {
                mode: continueMode,
                replyTarget,
            });
            await delivery.sendCardWithFallback(
                event.messageId,
                syntheticEvent.chatId,
                turn.session.bugId,
                delivery.bugCardBuilder.buildPromptCard(turn),
            );
        } catch (err) {
            if (isSessionAbortedError(err)) {
                log.info(`Continue (${continueMode}) aborted for bug ${bugId}`);
                return;
            }
            const message = err instanceof Error ? err.message : String(err);
            await delivery.sendCardWithFallback(
                event.messageId,
                syntheticEvent.chatId,
                bugId,
                delivery.bugCardBuilder.createBugCard({
                    bugId,
                    color: 'red',
                    bugTitle: session.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `${actionLabel}失败：${message}`,
                }),
            );
        } finally {
            pendingContinueBugs.delete(bugId);
        }
    });

    return {
        toast: {
            type: 'info',
            content: `已开始${actionLabel}...`,
        },
        card: {
            type: 'raw',
            data: progressCard.build(),
        },
    };
}
