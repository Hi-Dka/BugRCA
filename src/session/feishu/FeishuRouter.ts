import {
    type CardActionEvent,
    type CardBuilder,
    type MessageEvent,
    type ReceiverTarget,
    type SendMessageResult,
    resolveDefaultReceiverTarget,
} from '../../notification';
import { logger } from '../../utils/logger';
import { type BugId, toBugId } from '../../zentao';
import { SessionError } from '../errors/SessionError';
import {
    type ActiveOpenSessionResult,
    type BugSessionRecord,
    type OpenSessionResult,
    type PollerOpenNotificationOutcome,
    type PromptSessionResult,
} from '../types/SessionTypes';
import {
    CONTINUE_ANALYSIS_ACTION_KIND,
    FeishuBugCardBuilder,
    REPORT_TOGGLE_ACTION_KIND,
} from './FeishuBugCardBuilder';
import { FeishuStatusService } from './FeishuStatusService';
import {
    type BugCardOptions,
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    buildFormatErrorCard,
    buildHelpCard,
} from './cardFormatter';
import { parseGroupCommand } from './commandParser';
import { type FeishuBugListFilter, type FeishuRouterConfig, type ParsedFeishuCommand } from './types';

const log = logger.tag('FeishuRouter');

/**
 * Routes Feishu group `@bot` commands, quote-reply follow-ups, and card actions to
 * {@link SessionManager}, delegating status queries to {@link FeishuStatusService} and card
 * rendering to {@link FeishuBugCardBuilder}.
 */
export class FeishuRouter {
    private readonly maxCardMarkdownLength: number;
    private readonly allowedChatIds: ReadonlySet<string>;
    private readonly hasChatAllowlist: boolean;
    private readonly allowedUserIds: ReadonlySet<string>;
    private readonly allowedOpenIds: ReadonlySet<string>;
    private readonly hasSenderAllowlist: boolean;
    private readonly statusService: FeishuStatusService;
    private readonly bugCardBuilder: FeishuBugCardBuilder;
    private unsubscribeMessage: (() => void) | undefined;
    private unsubscribeCardAction: (() => void) | undefined;
    private readonly backgroundTasks = new Set<Promise<void>>();
    private readonly pendingOpenBugs = new Set<number>();
    private readonly pendingContinueBugs = new Set<number>();
    private readonly pendingMessageBugIds = new Map<string, BugId>();

    constructor(private readonly config: FeishuRouterConfig) {
        this.maxCardMarkdownLength =
            config.maxCardMarkdownLength ?? DEFAULT_MAX_CARD_MARKDOWN_LENGTH;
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

        this.statusService = new FeishuStatusService({
            createCard: () => this.config.notification.createCard(),
            store: config.store,
            zentao: config.zentao,
            zentaoBaseUrl: config.zentaoBaseUrl,
            formatBugUrl: config.formatBugUrl,
            maxCardMarkdownLength: this.maxCardMarkdownLength,
        });
        this.bugCardBuilder = new FeishuBugCardBuilder({
            createCard: () => this.config.notification.createCard(),
            zentaoBaseUrl: config.zentaoBaseUrl,
            formatBugUrl: config.formatBugUrl,
            maxCardMarkdownLength: this.maxCardMarkdownLength,
        });
    }

    /**
     * Subscribes to inbound Feishu messages and report-card actions on the notification adapter.
     */
    start(): void {
        if (!this.unsubscribeMessage) {
            this.unsubscribeMessage = this.config.notification.onMessage(async (event) => {
                await this.handleMessage(event);
            });
        }
        if (!this.unsubscribeCardAction && this.config.notification.onCardAction) {
            this.unsubscribeCardAction = this.config.notification.onCardAction((event) =>
                this.handleCardAction(event),
            );
        }
    }

    /**
     * Unsubscribes from inbound Feishu messages and card actions.
     */
    stop(): void {
        if (this.unsubscribeMessage) {
            this.unsubscribeMessage();
            this.unsubscribeMessage = undefined;
        }
        if (this.unsubscribeCardAction) {
            this.unsubscribeCardAction();
            this.unsubscribeCardAction = undefined;
        }
    }

    /**
     * Waits until all in-flight background analysis and prompt tasks settle.
     */
    async waitForIdle(): Promise<void> {
        while (this.backgroundTasks.size > 0) {
            await Promise.allSettled([...this.backgroundTasks]);
        }
    }

    /**
     * Processes a single inbound Feishu {@link MessageEvent}.
     */
    async handleMessage(event: MessageEvent): Promise<void> {
        if (event.chatType !== 'group') {
            log.debug(`Ignoring non-group Feishu message ${event.messageId} (chatType=${event.chatType})`);
            return;
        }
        if (this.hasChatAllowlist && !this.allowedChatIds.has(event.chatId)) {
            log.warn(
                `Rejected unauthorized Feishu group chat ${event.chatId} for message ${event.messageId}`,
            );
            return;
        }

        const parsed = this.parseIncomingCommand(event);
        if (parsed.kind === 'ignored') {
            log.debug(
                `Ignoring unaddressed group Feishu message ${event.messageId} (reason=${parsed.reason})`,
            );
            return;
        }

        if (!this.isAuthorizedSender(event.sender)) {
            log.warn(
                `Rejected unauthorized Feishu group message ${event.messageId} (userId=${event.sender?.userId ?? 'none'}, openId=${event.sender?.openId ?? 'none'})`,
            );
            return;
        }

        const senderRole = event.senderRole;
        const isCollaborator = senderRole === 'collaborator';

        if (parsed.kind === 'invalid') {
            const bugUrl =
                parsed.bugId !== undefined ? this.statusService.resolveBugUrl(parsed.bugId) : undefined;
            const card = buildFormatErrorCard(
                () => this.config.notification.createCard(),
                parsed,
                bugUrl,
                { role: senderRole },
            );
            await this.config.notification.replyCard(event.messageId, card);
            return;
        }

        switch (parsed.kind) {
            case 'help':
                await this.config.notification.replyCard(
                    event.messageId,
                    buildHelpCard(() => this.config.notification.createCard(), {
                        role: senderRole,
                    }),
                );
                return;
            case 'chat_id': {
                const card = this.config.notification
                    .createCard()
                    .setTitle('当前群聊 Chat ID', 'blue')
                    .addMarkdown(`Chat ID：${event.chatId}`);
                await this.config.notification.replyCard(event.messageId, card);
                return;
            }
            case 'claim':
                log.debug(`Ignoring gateway control-plane claim command in router for chat ${event.chatId}`);
                return;
            case 'member':
                if (isCollaborator) {
                    await this.replyRoleDeniedCard(event, 'member');
                } else {
                    log.debug(
                        `Ignoring gateway control-plane member command in router for chat ${event.chatId}`,
                    );
                }
                return;
            case 'list':
                this.handleListCommand(event, parsed.filter);
                return;
            case 'bug_status':
                this.handleBugStatusCommand(event, parsed.bugId);
                return;
            case 'analysis':
                if (isCollaborator) {
                    await this.replyRoleDeniedCard(event, 'analysis', parsed.bugId);
                    return;
                }
                await this.handleAnalysisCommand(event, parsed.bugId);
                return;
            case 'force':
                if (isCollaborator) {
                    await this.replyRoleDeniedCard(event, 'force', parsed.bugId);
                    return;
                }
                await this.handleForceCommand(event, parsed.bugId);
                return;
            case 'close':
                if (isCollaborator) {
                    await this.replyRoleDeniedCard(event, 'close', parsed.bugId);
                    return;
                }
                this.handleCloseCommand(event, parsed.bugId);
                return;
            case 'prompt':
                await this.handlePromptCommand(event, parsed.bugId, parsed.prompt);
                return;
        }
    }

    /**
     * Handles interactive card actions (`bugrca_continue` and legacy `bugrca_report_toggle`).
     */
    async handleCardAction(event: CardActionEvent): Promise<Record<string, unknown> | undefined> {
        const value = event.actionValue;
        if (!value) {
            return undefined;
        }

        const kind = value['kind'];
        if (kind === REPORT_TOGGLE_ACTION_KIND) {
            return {
                toast: {
                    type: 'info',
                    content: '当前已支持卡片内原生展开，历史报告请查看本地 BugLog/report.md',
                },
            };
        }
        if (kind === CONTINUE_ANALYSIS_ACTION_KIND) {
            if (
                (this.hasChatAllowlist &&
                    event.chatId !== undefined &&
                    !this.allowedChatIds.has(event.chatId)) ||
                !this.isAuthorizedSender(event)
            ) {
                return {
                    toast: {
                        type: 'warning',
                        content: '无权限执行此操作',
                    },
                };
            }
            if (event.senderRole === 'collaborator') {
                return {
                    toast: {
                        type: 'warning',
                        content: '仅群项目管理员可执行继续分析或继续回答操作',
                    },
                };
            }
            return this.handleContinueAction(event, value);
        }

        return undefined;
    }

    /**
     * Proactively pushes an expandable RCA completion card when background poller opens or reopens a bug.
     */
    async notifyPollerOpenResult(outcome: PollerOpenNotificationOutcome): Promise<void> {
        await this.sendProactiveBugCard(
            outcome.session.bugId,
            this.bugCardBuilder.buildOpenCompletionCard(outcome, 'normal'),
        );
    }

    /**
     * Proactively pushes an error card when background poller fails analyzing a bug.
     */
    async notifyPollerOpenError(info: {
        bugId: BugId;
        title: string;
        errorMessage: string;
    }): Promise<void> {
        await this.sendProactiveBugCard(
            info.bugId,
            this.bugCardBuilder.buildPollerOpenErrorCard(info),
        );
    }

    /**
     * Proactively notifies Feishu when background poller closes an active session after ZenTao status changes.
     */
    async notifyPollerClosed(info: {
        session: BugSessionRecord;
        zentaoStatus: string;
        assignedTo?: string | undefined;
    }): Promise<void> {
        await this.sendProactiveBugCard(
            info.session.bugId,
            this.bugCardBuilder.buildPollerClosedCard(info),
        );
    }

    private resolveBotOpenId(): string | undefined {
        const live = this.config.getBotOpenId?.()?.trim();
        if (live && live.length > 0) {
            return live;
        }
        const configured = this.config.botOpenId?.trim();
        return configured && configured.length > 0 ? configured : undefined;
    }

    private parseIncomingCommand(event: MessageEvent): ParsedFeishuCommand {
        const botOpenId = this.resolveBotOpenId() ?? event.botOpenId;
        const initial = parseGroupCommand(event, { botOpenId });
        const canFallbackToReply =
            (initial.kind === 'ignored' && initial.reason === 'not_addressed') ||
            (initial.kind === 'invalid' &&
                (initial.reason === 'unknown_command' || initial.reason === 'slash_command_disallowed'));

        if (
            canFallbackToReply &&
            (event.parentId !== undefined ||
                event.rootId !== undefined ||
                event.threadId !== undefined)
        ) {
            for (const candidateId of [event.parentId, event.rootId]) {
                if (candidateId !== undefined) {
                    const pendingBugId = this.pendingMessageBugIds.get(candidateId);
                    if (pendingBugId !== undefined) {
                        return parseGroupCommand(event, { boundBugId: pendingBugId, botOpenId });
                    }
                }
            }
            if (this.config.store.findFeishuBinding) {
                const binding = this.config.store.findFeishuBinding({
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

    private async replyRoleDeniedCard(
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
            .addMarkdown(
                `当前你的群内角色为协作者，不能执行 ${action} 操作。\n${bugHint}`,
            );
        await this.sendCardWithFallback(event.messageId, event.chatId, undefined, card);
    }

    private handleListCommand(event: MessageEvent, filter?: FeishuBugListFilter): void {
        this.enqueueBackground(event, async () => {
            try {
                const card = await this.statusService.buildListStatusCard(filter);
                await this.sendCardWithFallback(event.messageId, event.chatId, undefined, card);
            } catch (err) {
                await this.replyCommandErrorCard(event, '查询任务列表失败', err);
            }
        });
    }

    private handleBugStatusCommand(event: MessageEvent, bugId: BugId): void {
        this.enqueueBackground(event, async () => {
            try {
                const { card, hasSession } =
                    await this.statusService.buildSingleBugStatusCard(bugId);
                const outboundCtx = this.outboundBindingContext(event);
                const sent = await this.sendCardWithFallback(
                    event.messageId,
                    event.chatId,
                    hasSession ? bugId : undefined,
                    card,
                    hasSession ? outboundCtx : undefined,
                );
                if (hasSession && sent) {
                    this.recordFeishuBinding(event, bugId);
                }
            } catch (err) {
                await this.replyCommandErrorCard(event, '查询 Bug 状态失败', err, bugId);
            }
        });
    }

    private async handleAnalysisCommand(event: MessageEvent, bugId: BugId): Promise<void> {
        const session = this.config.store.getSession(bugId);

        if (session?.status === 'analyzing' || this.pendingOpenBugs.has(bugId)) {
            this.recordFeishuBinding(event, bugId);
            await this.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'blue',
                    bugTitle: session?.title,
                    markdown: `Bug #${bugId} 正在分析中，请稍候完成后再查看结果或发起对话。`,
                },
                session ? this.outboundBindingContext(event) : undefined,
            );
            return;
        }

        if (session?.status === 'active' || session?.status === 'force') {
            this.recordFeishuBinding(event, bugId);
            await this.replyWithBugCard(
                event.messageId,
                this.bugCardBuilder.buildAlreadyAnalyzedCardOptions(session),
                this.outboundBindingContext(event),
            );
            return;
        }

        if (session?.status === 'closed' || session?.status === 'force_closed') {
            this.recordFeishuBinding(event, bugId);
            await this.replyWithBugCard(
                event.messageId,
                this.bugCardBuilder.buildClosedCardOptions(
                    session,
                    `该 Bug 会话已关闭，默认不重新开启分析。如需强行重新分析，请发送 @机器人 ${bugId} force。`,
                ),
                this.outboundBindingContext(event),
            );
            return;
        }

        this.pendingOpenBugs.add(bugId);
        this.pendingMessageBugIds.set(event.messageId, bugId);
        let progressSent: SendMessageResult;
        try {
            progressSent = await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: '已收到分析指令，正在核对禅道状态并准备分析，请稍候...',
            });
        } catch (err) {
            this.pendingOpenBugs.delete(bugId);
            this.pendingMessageBugIds.delete(event.messageId);
            throw err;
        }
        if (progressSent.messageId) {
            this.pendingMessageBugIds.set(progressSent.messageId, bugId);
        }

        this.enqueueBackground(event, async () => {
            const replyTarget = { messageId: event.messageId, chatId: event.chatId };
            const outboundCtx = this.outboundBindingContext(event);
            let outcome: OpenSessionResult;
            try {
                outcome = await this.config.sessionManager.openSession(bugId, {
                    source: 'feishu',
                    mode: 'normal',
                    skipIfZenTaoTerminal: true,
                    replyTarget,
                    onClaimed: () => {
                        this.recordFeishuBinding(event, bugId);
                        this.recordOutboundBinding(bugId, progressSent, outboundCtx);
                    },
                });
            } catch (err) {
                if (this.isAbortedError(err)) {
                    log.info(`Analysis aborted for bug ${bugId}`);
                    await this.patchProgressCard(progressSent.messageId, {
                        bugId,
                        color: 'grey',
                        bugTitle: session?.title,
                        headerTags: [{ text: '已中止', color: 'neutral' }],
                        markdown: '⏹️ 已收到关闭指令，本次分析已中止。',
                    });
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                const latestSession = this.config.store.getSession(bugId);
                if (latestSession) {
                    this.recordFeishuBinding(event, bugId);
                    this.recordOutboundBinding(bugId, progressSent, outboundCtx);
                }
                await this.replyWithBugCard(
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
                await this.patchProgressCard(progressSent.messageId, {
                    bugId,
                    color: 'red',
                    bugTitle: latestSession?.title ?? session?.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: '❌ 分析失败，详情与重试方式见下方卡片。',
                });
                return;
            } finally {
                this.pendingOpenBugs.delete(bugId);
                this.pendingMessageBugIds.delete(event.messageId);
                if (progressSent.messageId) {
                    this.pendingMessageBugIds.delete(progressSent.messageId);
                }
            }

            if (outcome.action === 'skipped_terminal') {
                const detail = outcome.zentaoDetail.bug;
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'grey',
                    bugTitle: detail.title,
                    headerTags: [{ text: '已跳过', color: 'neutral' }],
                    markdown: `该 Bug 在禅道中已处于 ${detail.status} 状态，无需进入分析步骤（未写入本地会话数据库）。如需强制分析，可发送 @机器人 ${bugId} force。`,
                });
                await this.patchProgressCard(progressSent.messageId, {
                    bugId,
                    color: 'grey',
                    bugTitle: detail.title,
                    headerTags: [{ text: '已跳过', color: 'neutral' }],
                    markdown: '⏭️ 该 Bug 在禅道处于终态，已跳过分析（详情见下方卡片）。',
                });
                return;
            }

            if (outcome.action === 'reused') {
                this.recordFeishuBinding(event, bugId);
                this.recordOutboundBinding(bugId, progressSent, outboundCtx);
                await this.replyWithBugCard(
                    event.messageId,
                    this.bugCardBuilder.buildReusedSessionCardOptions(outcome.session),
                    outboundCtx,
                );
                await this.patchProgressCard(progressSent.messageId, {
                    bugId,
                    color: 'green',
                    bugTitle: outcome.session.title,
                    headerTags: [{ text: '已复用', color: 'green' }],
                    bugLogDir: outcome.session.bugLogDir,
                    markdown: '✅ 已复用当前活跃会话，请查看下方卡片。',
                });
                return;
            }

            this.recordFeishuBinding(event, bugId);
            this.recordOutboundBinding(bugId, progressSent, outboundCtx);
            await this.replyOpenCompletionCard(event.messageId, outcome, 'normal', event);
            await this.patchProgressCard(progressSent.messageId, {
                bugId,
                color: 'green',
                bugTitle: outcome.session.title,
                headerTags: [{ text: '已完成', color: 'green' }],
                bugLogDir: outcome.session.bugLogDir,
                markdown: '✅ 分析已完成，请查看下方最新报告卡片。',
            });
        });
    }

    private async handleForceCommand(event: MessageEvent, bugId: BugId): Promise<void> {
        const session = this.config.store.getSession(bugId);

        if (session?.status === 'analyzing' || this.pendingOpenBugs.has(bugId)) {
            this.recordFeishuBinding(event, bugId);
            await this.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'red',
                    bugTitle: session?.title,
                    headerTags: [{ text: '分析中', color: 'blue' }],
                    markdown: `Bug #${bugId} 当前正在初始分析中，禁止执行 force 强制开启。请等待分析完成，或发送 @机器人 ${bugId} close 强行中断。`,
                },
                session ? this.outboundBindingContext(event) : undefined,
            );
            return;
        }

        if (session?.status === 'force') {
            this.recordFeishuBinding(event, bugId);
            await this.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'green',
                    bugTitle: session.title,
                    headerTags: [{ text: '已锁定', color: 'orange' }],
                    bugLogDir: session.bugLogDir,
                    markdown: `已处于强制锁定状态，不会随禅道变更自动关闭；可直接发送 @机器人 ${bugId} 你的问题 继续追问，或发送 @机器人 ${bugId} close 关闭。`,
                },
                this.outboundBindingContext(event),
            );
            return;
        }

        if (session?.status === 'active') {
            this.enqueueBackground(event, async () => {
                const replyTarget = { messageId: event.messageId, chatId: event.chatId };
                const outboundCtx = this.outboundBindingContext(event);
                try {
                    const outcome = await this.config.sessionManager.forceOpenSession(bugId, {
                        source: 'feishu',
                        replyTarget,
                    });
                    this.recordFeishuBinding(event, bugId);
                    if (outcome.action === 'promoted') {
                        await this.replyWithBugCard(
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
                        await this.replyWithBugCard(
                            event.messageId,
                            this.bugCardBuilder.buildReusedSessionCardOptions(outcome.session),
                            outboundCtx,
                        );
                        return;
                    }
                    await this.replyOpenCompletionCard(event.messageId, outcome, 'force', event);
                } catch (err) {
                    if (this.isAbortedError(err)) {
                        log.info(`Force-open aborted for bug ${bugId}`);
                        return;
                    }
                    const message = err instanceof Error ? err.message : String(err);
                    const latestSession = this.config.store.getSession(bugId);
                    await this.replyWithBugCard(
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

        this.pendingOpenBugs.add(bugId);
        this.pendingMessageBugIds.set(event.messageId, bugId);
        let progressSent: SendMessageResult;
        try {
            progressSent = await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: '已收到强制分析指令（force），正在绕过终态拦截并拉起分析，请稍候...',
            });
        } catch (err) {
            this.pendingOpenBugs.delete(bugId);
            this.pendingMessageBugIds.delete(event.messageId);
            throw err;
        }
        if (progressSent.messageId) {
            this.pendingMessageBugIds.set(progressSent.messageId, bugId);
        }

        this.enqueueBackground(event, async () => {
            const replyTarget = { messageId: event.messageId, chatId: event.chatId };
            const outboundCtx = this.outboundBindingContext(event);
            let outcome: ActiveOpenSessionResult;
            try {
                outcome = await this.config.sessionManager.forceOpenSession(bugId, {
                    source: 'feishu',
                    replyTarget,
                    onClaimed: () => {
                        this.recordFeishuBinding(event, bugId);
                        this.recordOutboundBinding(bugId, progressSent, outboundCtx);
                    },
                });
            } catch (err) {
                if (this.isAbortedError(err)) {
                    log.info(`Force-open aborted for bug ${bugId}`);
                    await this.patchProgressCard(progressSent.messageId, {
                        bugId,
                        color: 'grey',
                        bugTitle: session?.title,
                        headerTags: [{ text: '已中止', color: 'neutral' }],
                        markdown: '⏹️ 已收到关闭指令，本次强制分析已中止。',
                    });
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                const latestSession = this.config.store.getSession(bugId);
                if (latestSession) {
                    this.recordFeishuBinding(event, bugId);
                    this.recordOutboundBinding(bugId, progressSent, outboundCtx);
                }
                await this.replyWithBugCard(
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
                await this.patchProgressCard(progressSent.messageId, {
                    bugId,
                    color: 'red',
                    bugTitle: latestSession?.title ?? session?.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: '❌ 强制分析失败，详情见下方卡片。',
                });
                return;
            } finally {
                this.pendingOpenBugs.delete(bugId);
                this.pendingMessageBugIds.delete(event.messageId);
                if (progressSent.messageId) {
                    this.pendingMessageBugIds.delete(progressSent.messageId);
                }
            }

            if (outcome.action === 'promoted') {
                this.recordFeishuBinding(event, bugId);
                this.recordOutboundBinding(bugId, progressSent, outboundCtx);
                await this.replyWithBugCard(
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
                await this.patchProgressCard(progressSent.messageId, {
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
                this.recordFeishuBinding(event, bugId);
                this.recordOutboundBinding(bugId, progressSent, outboundCtx);
                await this.replyWithBugCard(
                    event.messageId,
                    this.bugCardBuilder.buildReusedSessionCardOptions(outcome.session),
                    outboundCtx,
                );
                await this.patchProgressCard(progressSent.messageId, {
                    bugId,
                    color: 'green',
                    bugTitle: outcome.session.title,
                    headerTags: [{ text: '已复用', color: 'green' }],
                    bugLogDir: outcome.session.bugLogDir,
                    markdown: '✅ 已复用当前会话，请查看下方卡片。',
                });
                return;
            }

            this.recordFeishuBinding(event, bugId);
            this.recordOutboundBinding(bugId, progressSent, outboundCtx);
            await this.replyOpenCompletionCard(event.messageId, outcome, 'force', event);
            await this.patchProgressCard(progressSent.messageId, {
                bugId,
                color: 'green',
                bugTitle: outcome.session.title,
                headerTags: [{ text: '已锁定', color: 'orange' }],
                bugLogDir: outcome.session.bugLogDir,
                markdown: '✅ 强制分析已完成并锁定，请查看下方最新报告卡片。',
            });
        });
    }

    private handleCloseCommand(event: MessageEvent, bugId: BugId): void {
        this.enqueueBackground(event, async () => {
            try {
                const result = await this.config.sessionManager.forceCloseSession(bugId);

                if (!result.closed) {
                    if (result.session?.status === 'force_closed') {
                        this.recordFeishuBinding(event, bugId);
                        await this.replyWithBugCard(
                            event.messageId,
                            this.bugCardBuilder.buildClosedCardOptions(
                                result.session,
                                `Bug #${bugId} 已处于 force_closed 状态，后台 Poller 不会自动拉起。如需重开请发送 @机器人 ${bugId} force。`,
                            ),
                            this.outboundBindingContext(event),
                        );
                        return;
                    }

                    await this.replyWithBugCard(event.messageId, {
                        bugId,
                        color: 'grey',
                        markdown: `Bug #${bugId} 当前没有活跃会话记录，无需关闭。`,
                    });
                    return;
                }

                if (!result.session) {
                    await this.replyWithBugCard(event.messageId, {
                        bugId,
                        color: 'grey',
                        markdown: `已强行打断并终止 Bug #${bugId} 的分析启动流程。`,
                    });
                    return;
                }

                const note = result.abortedInFlight
                    ? `已强行打断运行中的任务并强制关闭 Bug #${bugId} 会话（状态已置为 force_closed），关联工作区与分支已清理，后台 Poller 将不再自动拉起。`
                    : `已强制关闭 Bug #${bugId} 会话（状态已置为 force_closed），关联工作区与分支已清理，后台 Poller 将不再自动拉起。`;

                this.recordFeishuBinding(event, bugId);
                await this.replyWithBugCard(
                    event.messageId,
                    this.bugCardBuilder.buildClosedCardOptions(result.session, note),
                    this.outboundBindingContext(event),
                );
            } catch (err) {
                await this.replyCommandErrorCard(event, '关闭会话失败', err, bugId);
            }
        });
    }

    private async handlePromptCommand(
        event: MessageEvent,
        bugId: BugId,
        prompt: string,
    ): Promise<void> {
        const session = this.config.store.getSession(bugId);

        if (session?.status === 'analyzing' || this.pendingOpenBugs.has(bugId)) {
            if (session) {
                this.recordFeishuBinding(event, bugId);
            }
            await this.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'blue',
                    bugTitle: session?.title,
                    markdown: `Bug #${bugId} 正在进行初始分析，请稍候完成后再发送对话问题。`,
                },
                session ? this.outboundBindingContext(event) : undefined,
            );
            return;
        }

        if (!session) {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'orange',
                markdown: `Bug #${bugId} 尚未开始分析，请先发送 @机器人 ${bugId} analysis（或 @机器人 ${bugId} force）。`,
            });
            return;
        }

        if (session.status === 'closed' || session.status === 'force_closed') {
            this.recordFeishuBinding(event, bugId);
            await this.replyWithBugCard(
                event.messageId,
                this.bugCardBuilder.buildClosedCardOptions(
                    session,
                    `Bug #${bugId} 会话已关闭（当前状态：${session.status}），无法继续对话。如需重新分析请发送 @机器人 ${bugId} force。`,
                ),
                this.outboundBindingContext(event),
            );
            return;
        }

        if (session.status === 'failed') {
            this.recordFeishuBinding(event, bugId);
            await this.replyWithBugCard(
                event.messageId,
                {
                    bugId,
                    color: 'orange',
                    bugTitle: session.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `上次分析失败${session.errorMessage ? `（${session.errorMessage}）` : ''}，无法继续追问。`,
                    footerNote: `请先发送 @机器人 ${bugId} analysis 重试，或 @机器人 ${bugId} force 强制重新分析`,
                },
                this.outboundBindingContext(event),
            );
            return;
        }

        this.enqueueBackground(event, async () => {
            const replyTarget = { messageId: event.messageId, chatId: event.chatId };
            const outboundCtx = this.outboundBindingContext(event);
            this.recordFeishuBinding(event, bugId);
            let turn: PromptSessionResult;
            try {
                turn = await this.config.sessionManager.promptSession(bugId, prompt, {
                    replyTarget,
                });
            } catch (err) {
                if (this.isAbortedError(err)) {
                    log.info(`Prompt turn aborted for bug ${bugId}`);
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                await this.replyWithBugCard(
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

            const card = this.bugCardBuilder.buildPromptCard(turn);
            await this.sendCardWithFallback(
                event.messageId,
                event.chatId,
                turn.session.bugId,
                card,
                outboundCtx,
            );
        });
    }

    private handleContinueAction(
        event: CardActionEvent,
        value: Record<string, unknown>,
    ): Record<string, unknown> {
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
        const session = this.config.store.getSession(bugId);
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
                  : session.initialStopReason !== undefined &&
                      session.initialStopReason !== 'end_turn'
                    ? 'resume_analysis'
                    : 'resume_followup';
        const isFollowupResume = continueMode === 'resume_followup';
        const actionLabel = isFollowupResume ? '继续回答' : '继续分析';
        const resumePrompt = isFollowupResume
            ? '请接着刚才中断的地方继续回答上一个追问问题，仅输出该问题的结果，无需重新输出完整根因分析报告。'
            : '请接着刚才中断的地方继续完成分析，并直接输出完整根因结论。';

        if (this.pendingOpenBugs.has(bugId) || this.pendingContinueBugs.has(bugId)) {
            return {
                toast: {
                    type: 'info',
                    content: `正在${actionLabel}中，请稍候...`,
                },
            };
        }

        this.pendingContinueBugs.add(bugId);
        const progressCard = this.bugCardBuilder.createBugCard({
            bugId,
            color: 'blue',
            bugTitle: session.title,
            headerTags: [{ text: isFollowupResume ? '回答中' : '分析中', color: 'blue' }],
            bugLogDir: session.bugLogDir,
            markdown: `正在后台${actionLabel}，请稍候...`,
        });

        const syntheticEvent: MessageEvent = {
            messageId: event.messageId ?? `card_continue_${bugId}`,
            chatId: event.chatId ?? this.resolveBindingChatId(bugId) ?? '',
            chatType: 'group',
            messageType: 'text',
            content: '',
            raw: event.raw,
        };

        this.enqueueBackground(syntheticEvent, async () => {
            try {
                const replyTarget = {
                    ...(event.messageId !== undefined && { messageId: event.messageId }),
                    ...(syntheticEvent.chatId.length > 0 && { chatId: syntheticEvent.chatId }),
                };
                const turn = await this.config.sessionManager.promptSession(bugId, resumePrompt, {
                    mode: continueMode,
                    replyTarget,
                });
                await this.sendCardWithFallback(
                    event.messageId,
                    syntheticEvent.chatId,
                    turn.session.bugId,
                    this.bugCardBuilder.buildPromptCard(turn),
                );
            } catch (err) {
                if (this.isAbortedError(err)) {
                    log.info(`Continue (${continueMode}) aborted for bug ${bugId}`);
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                await this.sendCardWithFallback(
                    event.messageId,
                    syntheticEvent.chatId,
                    bugId,
                    this.bugCardBuilder.createBugCard({
                        bugId,
                        color: 'red',
                        bugTitle: session.title,
                        headerTags: [{ text: '失败', color: 'red' }],
                        markdown: `${actionLabel}失败：${message}`,
                    }),
                );
            } finally {
                this.pendingContinueBugs.delete(bugId);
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

    private async replyOpenCompletionCard(
        messageId: string,
        outcome: {
            session: BugSessionRecord;
            promptResult?: { text: string; stopReason: string } | undefined;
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

    private async sendCardWithFallback(
        messageId: string | undefined,
        chatId: string,
        bugId: BugId | undefined,
        card: CardBuilder,
        outboundContext?: {
            chatId?: string | undefined;
            rootId?: string | undefined;
            threadId?: string | undefined;
        },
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
            const sent = await this.config.notification.sendCard({ type: 'chat_id', id: chatId }, card);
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

    private async replyWithBugCard(
        messageId: string,
        options: BugCardOptions,
        bindingContext?: {
            chatId?: string | undefined;
            rootId?: string | undefined;
            threadId?: string | undefined;
        },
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

    private async patchProgressCard(messageId: string, options: BugCardOptions): Promise<void> {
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

    private resolveBindingChatId(bugId: BugId): string | undefined {
        const bindings = this.config.store.listFeishuBindingsByBugId?.(bugId) ?? [];
        return bindings[bindings.length - 1]?.chatId;
    }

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

    private async sendProactiveBugCard(bugId: BugId, card: CardBuilder): Promise<void> {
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

    private isAuthorizedSender(
        sender: { userId?: string | undefined; openId?: string | undefined } | undefined,
    ): boolean {
        if (!this.hasSenderAllowlist) {
            return true;
        }
        const userId = sender?.userId?.trim();
        if (userId && this.allowedUserIds.has(userId)) {
            return true;
        }
        const openId = sender?.openId?.trim();
        if (openId && this.allowedOpenIds.has(openId)) {
            return true;
        }
        return false;
    }

    private outboundBindingContext(event: MessageEvent): {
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

    private recordOutboundBinding(
        bugId: BugId,
        sent: SendMessageResult | undefined,
        context?: {
            chatId?: string | undefined;
            chatType?: MessageEvent['chatType'] | undefined;
            rootId?: string | undefined;
            threadId?: string | undefined;
        },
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

    private recordFeishuBinding(event: MessageEvent, bugId: BugId): void {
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

    private isAbortedError(err: unknown): boolean {
        return err instanceof SessionError && err.kind === 'aborted';
    }

    private async replyCommandErrorCard(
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
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `${title}：${message}`,
                }),
            );
            return;
        }

        const errCard = this.config.notification
            .createCard()
            .setTitle(title, 'red')
            .addMarkdown(`处理命令时发生错误：${message}`);
        await this.sendCardWithFallback(event.messageId, event.chatId, undefined, errCard);
    }

    private enqueueBackground(event: MessageEvent, work: () => Promise<void>): void {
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
}
