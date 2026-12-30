import { type MessageEvent } from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { type BugId } from '../../zentao';
import { type PromptSessionResult } from '../../session';
import { type FeishuStatusService } from './FeishuStatusService';
import { parseGroupCommand } from '../commandParser';
import { type FeishuRouterDelivery, isSessionAbortedError } from './routerDelivery';
import {
    type FeishuBugListFilter,
    type FeishuRouterConfig,
    type ParsedFeishuCommand,
} from '../types';

/**
 * Resolves the router bot's Feishu `open_id` from the live getter in `config` first, falling back to the static `config.botOpenId`.
 *
 * @param config - Feishu router configuration containing optional `getBotOpenId` and `botOpenId`.
 * @returns The trimmed non-empty bot `open_id`, or `undefined` if neither source provides one.
 */
export function resolveRouterBotOpenId(config: FeishuRouterConfig): string | undefined {
    const live = config.getBotOpenId?.()?.trim();
    if (live && live.length > 0) {
        return live;
    }
    const configured = config.botOpenId?.trim();
    return configured && configured.length > 0 ? configured : undefined;
}

/**
 * Parses an incoming Feishu message event into a router command, falling back to pending or persisted thread bindings when the message is a reply without an explicit bug ID.
 *
 * @param config - Feishu router configuration providing bot identity and the Feishu binding store.
 * @param pendingMessageBugIds - Map from in-flight trigger/progress message IDs to their bug IDs.
 * @param event - Incoming Feishu message event to parse.
 * @returns The parsed `ParsedFeishuCommand` result.
 */
export function parseIncomingRouterCommand(
    config: FeishuRouterConfig,
    pendingMessageBugIds: ReadonlyMap<string, BugId>,
    event: MessageEvent,
): ParsedFeishuCommand {
    const botOpenId = resolveRouterBotOpenId(config) ?? event.botOpenId;
    const initial = parseGroupCommand(event, { botOpenId });
    const canFallbackToReply =
        (initial.kind === 'ignored' && initial.reason === 'not_addressed') ||
        (initial.kind === 'invalid' &&
            (initial.reason === 'unknown_command' ||
                initial.reason === 'slash_command_disallowed'));

    if (
        canFallbackToReply &&
        (event.parentId !== undefined ||
            event.rootId !== undefined ||
            event.threadId !== undefined)
    ) {
        for (const candidateId of [event.parentId, event.rootId]) {
            if (candidateId !== undefined) {
                const pendingBugId = pendingMessageBugIds.get(candidateId);
                if (pendingBugId !== undefined) {
                    return parseGroupCommand(event, { boundBugId: pendingBugId, botOpenId });
                }
            }
        }
        if (config.store.findFeishuBinding) {
            const binding = config.store.findFeishuBinding({
                ...(event.parentId !== undefined && { parentId: event.parentId }),
                ...(event.rootId !== undefined && { rootId: event.rootId }),
                ...(event.threadId !== undefined && { threadId: event.threadId }),
            });
            if (binding) {
                return parseGroupCommand(event, { boundBugId: binding.bugId, botOpenId });
            }
        }
    }
    return initial;
}

const log = logger.tag('FeishuRouter');

/**
 * Shared context passed to Feishu router handlers for list, status, close, and follow-up prompt commands.
 */
export interface RouterSessionHandlerContext {
    config: FeishuRouterConfig;
    statusService: FeishuStatusService;
    delivery: FeishuRouterDelivery;
    pendingOpenBugs: Set<number>;
}

/**
 * Enqueues a background task to build and send the Feishu task-list status card for an optional list filter.
 *
 * @param ctx - Shared router session handler context.
 * @param event - Incoming Feishu message event carrying the list command.
 * @param filter - Optional status filter narrowing the listed bug sessions.
 */
export function handleListCommand(
    ctx: RouterSessionHandlerContext,
    event: MessageEvent,
    filter?: FeishuBugListFilter,
): void {
    const { statusService, delivery } = ctx;
    delivery.enqueueBackground(event, async () => {
        try {
            const card = await statusService.buildListStatusCard(filter);
            await delivery.sendCardWithFallback(event.messageId, event.chatId, undefined, card);
        } catch (err) {
            await delivery.replyCommandErrorCard(event, '查询任务列表失败', err);
        }
    });
}

/**
 * Enqueues a background task to build and send the status card for a single bug, recording a Feishu binding when a session exists.
 *
 * @param ctx - Shared router session handler context.
 * @param event - Incoming Feishu message event carrying the status command.
 * @param bugId - Target ZenTao bug ID whose status is requested.
 */
export function handleBugStatusCommand(
    ctx: RouterSessionHandlerContext,
    event: MessageEvent,
    bugId: BugId,
): void {
    const { statusService, delivery } = ctx;
    delivery.enqueueBackground(event, async () => {
        try {
            const { card, hasSession } = await statusService.buildSingleBugStatusCard(bugId);
            const outboundCtx = delivery.outboundBindingContext(event);
            const sent = await delivery.sendCardWithFallback(
                event.messageId,
                event.chatId,
                hasSession ? bugId : undefined,
                card,
                hasSession ? outboundCtx : undefined,
            );
            if (hasSession && sent) {
                delivery.recordFeishuBinding(event, bugId);
            }
        } catch (err) {
            await delivery.replyCommandErrorCard(event, '查询 Bug 状态失败', err, bugId);
        }
    });
}

/**
 * Enqueues a background task to force-close a bug session (or abort an in-flight open) and reply with the resulting status card.
 *
 * @param ctx - Shared router session handler context.
 * @param event - Incoming Feishu message event carrying the close command.
 * @param bugId - Target ZenTao bug ID to force-close.
 */
export function handleCloseCommand(
    ctx: RouterSessionHandlerContext,
    event: MessageEvent,
    bugId: BugId,
): void {
    const { config, delivery } = ctx;
    delivery.enqueueBackground(event, async () => {
        try {
            const result = await config.sessionManager.forceCloseSession(bugId);

            if (!result.closed) {
                if (result.session?.status === 'force_closed') {
                    delivery.recordFeishuBinding(event, bugId);
                    await delivery.replyWithBugCard(
                        event.messageId,
                        delivery.bugCardBuilder.buildClosedCardOptions(
                            result.session,
                            `Bug #${bugId} 已处于 force_closed 状态，后台 Poller 不会自动拉起。如需重开请发送 @机器人 ${bugId} force。`,
                        ),
                        delivery.outboundBindingContext(event),
                    );
                    return;
                }

                await delivery.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'grey',
                    markdown: `Bug #${bugId} 当前没有活跃会话记录，无需关闭。`,
                });
                return;
            }

            if (!result.session) {
                await delivery.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'grey',
                    markdown: `已强行打断并终止 Bug #${bugId} 的分析启动流程。`,
                });
                return;
            }

            const note = result.abortedInFlight
                ? `已强行打断运行中的任务并强制关闭 Bug #${bugId} 会话（状态已置为 force_closed），关联工作区与分支已清理，后台 Poller 将不再自动拉起。`
                : `已强制关闭 Bug #${bugId} 会话（状态已置为 force_closed），关联工作区与分支已清理，后台 Poller 将不再自动拉起。`;

            delivery.recordFeishuBinding(event, bugId);
            await delivery.replyWithBugCard(
                event.messageId,
                delivery.bugCardBuilder.buildClosedCardOptions(result.session, note),
                delivery.outboundBindingContext(event),
            );
        } catch (err) {
            await delivery.replyCommandErrorCard(event, '关闭会话失败', err, bugId);
        }
    });
}

/**
 * Handles a follow-up prompt command for a bug by guarding against analyzing, missing, closed, or failed sessions before enqueuing the agent turn in the background.
 *
 * @param ctx - Shared router session handler context.
 * @param event - Incoming Feishu message event containing the user's question.
 * @param bugId - Target ZenTao bug ID for the follow-up prompt.
 * @param prompt - Follow-up prompt text to send to the active bug session.
 */
export async function handlePromptCommand(
    ctx: RouterSessionHandlerContext,
    event: MessageEvent,
    bugId: BugId,
    prompt: string,
): Promise<void> {
    const { config, delivery, pendingOpenBugs } = ctx;
    const session = config.store.getSession(bugId);

    if (session?.status === 'analyzing' || pendingOpenBugs.has(bugId)) {
        if (session) {
            delivery.recordFeishuBinding(event, bugId);
        }
        await delivery.replyWithBugCard(
            event.messageId,
            {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: `Bug #${bugId} 正在进行初始分析，请稍候完成后再发送对话问题。`,
            },
            session ? delivery.outboundBindingContext(event) : undefined,
        );
        return;
    }

    if (!session) {
        await delivery.replyWithBugCard(event.messageId, {
            bugId,
            color: 'orange',
            markdown: `Bug #${bugId} 尚未开始分析，请先发送 @机器人 ${bugId} analysis（或 @机器人 ${bugId} force）。`,
        });
        return;
    }

    if (session.status === 'closed' || session.status === 'force_closed') {
        delivery.recordFeishuBinding(event, bugId);
        await delivery.replyWithBugCard(
            event.messageId,
            delivery.bugCardBuilder.buildClosedCardOptions(
                session,
                `Bug #${bugId} 会话已关闭（当前状态：${session.status}），无法继续对话。如需重新分析请发送 @机器人 ${bugId} force。`,
            ),
            delivery.outboundBindingContext(event),
        );
        return;
    }

    if (session.status === 'failed') {
        delivery.recordFeishuBinding(event, bugId);
        await delivery.replyWithBugCard(
            event.messageId,
            {
                bugId,
                color: 'orange',
                bugTitle: session.title,
                headerTags: [{ text: '失败', color: 'red' }],
                markdown: `上次分析失败${session.errorMessage ? `（${session.errorMessage}）` : ''}，无法继续追问。`,
                footerNote: `请先发送 @机器人 ${bugId} analysis 重试，或 @机器人 ${bugId} force 强制重新分析`,
            },
            delivery.outboundBindingContext(event),
        );
        return;
    }

    delivery.enqueueBackground(event, async () => {
        const replyTarget = { messageId: event.messageId, chatId: event.chatId };
        const outboundCtx = delivery.outboundBindingContext(event);
        delivery.recordFeishuBinding(event, bugId);
        let turn: PromptSessionResult;
        try {
            turn = await config.sessionManager.promptSession(bugId, prompt, {
                replyTarget,
            });
        } catch (err) {
            if (isSessionAbortedError(err)) {
                log.info(`Prompt turn aborted for bug ${bugId}`);
                return;
            }
            const message = err instanceof Error ? err.message : String(err);
            await delivery.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'red',
                    bugTitle: session.title,
                    markdown: `对话执行失败：${message}`,
                },
                outboundCtx,
            );
            return;
        }

        const card = delivery.bugCardBuilder.buildPromptCard(turn);
        await delivery.sendCardWithFallback(
            event.messageId,
            event.chatId,
            turn.session.bugId,
            card,
            outboundCtx,
        );
    });
}
