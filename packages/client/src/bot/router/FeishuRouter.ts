import { type CardActionEvent, type MessageEvent } from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { type BugId } from '../../zentao';
import {
    type BugSessionRecord,
    type PollerOpenNotificationOutcome,
} from '../../session';
import {
    CONTINUE_ANALYSIS_ACTION_KIND,
    FeishuBugCardBuilder,
    REPORT_TOGGLE_ACTION_KIND,
} from '../cards';
import { FeishuStatusService } from './FeishuStatusService';
import {
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    buildFormatErrorCard,
    buildHelpCard,
} from '../cards';
import { handleAnalysisCommand } from './routerAnalysisHandler';
import { handleContinueAction } from './routerContinueHandler';
import { FeishuRouterDelivery } from './routerDelivery';
import { handleForceCommand } from './routerForceHandler';
import {
    handleBugStatusCommand,
    handleCloseCommand,
    handleListCommand,
    handlePromptCommand,
    parseIncomingRouterCommand,
} from './routerSessionHandlers';
import { type FeishuRouterConfig } from '../types';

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
    private readonly delivery: FeishuRouterDelivery;
    private unsubscribeMessage: (() => void) | undefined;
    private unsubscribeCardAction: (() => void) | undefined;
    private readonly pendingOpenBugs = new Set<number>();
    private readonly pendingContinueBugs = new Set<number>();
    private readonly pendingMessageBugIds = new Map<string, BugId>();

    /**
     * Creates a `FeishuRouter`, configures chat/sender allowlists, and initializes the status service, card builder, and delivery helper.
     *
     * @param config - Router configuration including session manager, store, notification adapter, optional ZenTao reader, and allowlists.
     */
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
        const detailSeparator =
            config.detailSeparator ?? config.promptTemplates?.detailSeparator;
        this.bugCardBuilder = new FeishuBugCardBuilder({
            createCard: () => this.config.notification.createCard(),
            zentaoBaseUrl: config.zentaoBaseUrl,
            formatBugUrl: config.formatBugUrl,
            maxCardMarkdownLength: this.maxCardMarkdownLength,
            ...(detailSeparator !== undefined && { detailSeparator }),
        });
        this.delivery = new FeishuRouterDelivery(config, this.bugCardBuilder);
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
        await this.delivery.waitForIdle();
    }

    /**
     * Processes a single inbound Feishu {@link MessageEvent}.
     */
    async handleMessage(event: MessageEvent): Promise<void> {
        if (event.chatType !== 'group') {
            log.debug(
                `Ignoring non-group Feishu message ${event.messageId} (chatType=${event.chatType})`,
            );
            return;
        }
        if (this.hasChatAllowlist && !this.allowedChatIds.has(event.chatId)) {
            log.warn(
                `Rejected unauthorized Feishu group chat ${event.chatId} for message ${event.messageId}`,
            );
            return;
        }

        const parsed = parseIncomingRouterCommand(this.config, this.pendingMessageBugIds, event);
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
                parsed.bugId !== undefined
                    ? this.statusService.resolveBugUrl(parsed.bugId)
                    : undefined;
            const card = buildFormatErrorCard(
                () => this.config.notification.createCard(),
                parsed,
                bugUrl,
                { role: senderRole },
            );
            await this.config.notification.replyCard(event.messageId, card);
            return;
        }

        const openCtx = {
            config: this.config,
            delivery: this.delivery,
            pendingOpenBugs: this.pendingOpenBugs,
            pendingMessageBugIds: this.pendingMessageBugIds,
        };
        const sessionCtx = {
            config: this.config,
            statusService: this.statusService,
            delivery: this.delivery,
            pendingOpenBugs: this.pendingOpenBugs,
        };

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
                    .setTitle('当前群聊 Chat ID', 'wathet')
                    .setIcon('info_outlined', 'wathet')
                    .setWidthMode('default')
                    .addMarkdown(`Chat ID：${event.chatId}`);
                await this.config.notification.replyCard(event.messageId, card);
                return;
            }
            case 'claim':
                log.debug(
                    `Ignoring gateway control-plane claim command in router for chat ${event.chatId}`,
                );
                return;
            case 'member':
                if (isCollaborator) {
                    await this.delivery.replyRoleDeniedCard(event, 'member');
                } else {
                    log.debug(
                        `Ignoring gateway control-plane member command in router for chat ${event.chatId}`,
                    );
                }
                return;
            case 'list':
                handleListCommand(sessionCtx, event, parsed.filter);
                return;
            case 'bug_status':
                handleBugStatusCommand(sessionCtx, event, parsed.bugId);
                return;
            case 'analysis':
                if (isCollaborator) {
                    await this.delivery.replyRoleDeniedCard(event, 'analysis', parsed.bugId);
                    return;
                }
                await handleAnalysisCommand(openCtx, event, parsed.bugId);
                return;
            case 'force':
                if (isCollaborator) {
                    await this.delivery.replyRoleDeniedCard(event, 'force', parsed.bugId);
                    return;
                }
                await handleForceCommand(openCtx, event, parsed.bugId);
                return;
            case 'close':
                if (isCollaborator) {
                    await this.delivery.replyRoleDeniedCard(event, 'close', parsed.bugId);
                    return;
                }
                handleCloseCommand(sessionCtx, event, parsed.bugId);
                return;
            case 'prompt':
                await handlePromptCommand(sessionCtx, event, parsed.bugId, parsed.prompt);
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
            return handleContinueAction(
                {
                    config: this.config,
                    delivery: this.delivery,
                    pendingOpenBugs: this.pendingOpenBugs,
                    pendingContinueBugs: this.pendingContinueBugs,
                },
                event,
                value,
            );
        }

        return undefined;
    }

    /**
     * Proactively pushes an expandable RCA completion card when background poller opens or reopens a bug.
     */
    async notifyPollerOpenResult(outcome: PollerOpenNotificationOutcome): Promise<void> {
        await this.delivery.sendProactiveBugCard(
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
        await this.delivery.sendProactiveBugCard(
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
        await this.delivery.sendProactiveBugCard(
            info.session.bugId,
            this.bugCardBuilder.buildPollerClosedCard(info),
        );
    }

    /**
     * Checks whether a message or card-action sender satisfies the configured `allowedUserIds` / `allowedOpenIds` allowlist.
     *
     * @param sender - Optional sender identity containing `userId` and/or `openId`.
     * @returns `true` when no sender allowlist is configured or the sender matches an allowed ID; otherwise `false`.
     */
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
}
