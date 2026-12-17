import { access } from 'node:fs/promises';
import path from 'node:path';
import { type SessionUpdate } from '../../agent';
import {
    type CardActionEvent,
    type CardBuilder,
    type CardColorTheme,
    type MessageEvent,
    type ReceiverTarget,
    resolveDefaultReceiverTarget,
} from '../../notification';
import { logger } from '../../utils/logger';
import {
    type BugId,
    type ZenTaoBugDetailData,
    type ZenTaoBugListItem,
    toBugId,
} from '../../zentao';
import { SessionError } from '../errors/SessionError';
import {
    extractFinalResponseFromPromptResult,
    formatMarkdownForFeishuCardV2,
    normalizeRcaReportMarkdown,
} from '../reportFormat';
import {
    type ActiveOpenSessionResult,
    type BugSessionRecord,
    type OpenSessionResult,
    type PollerOpenNotificationOutcome,
    type PromptSessionResult,
} from '../types/SessionTypes';
import {
    type BugCardButton,
    type BugCardField,
    type BugCardHeaderTag,
    type BugListEntryView,
    type BugListSection,
    type BugStatusCounts,
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    buildBugCard,
    buildBugListCard,
    buildCardReportPresentation,
    buildFormatErrorCard,
    buildHelpCard,
    buildSingleBugStatusCard,
    buildZenTaoBugUrl,
    formatLocalTimestamp,
} from './cardFormatter';
import { parseFeishuCommand } from './commandParser';
import { type FeishuBugListFilter, type FeishuRouterConfig } from './types';

const log = logger.tag('FeishuRouter');

const REPORT_TOGGLE_ACTION_KIND = 'bugrca_report_toggle';
const CONTINUE_ANALYSIS_ACTION_KIND = 'bugrca_continue';

/**
 * Routes personal-assistant Feishu `p2p` `/<bugId>` commands and conversations to
 * {@link SessionManager} and replies with standardized `Bug #<bugId>` Markdown cards.
 */
export class FeishuRouter {
    private readonly maxCardMarkdownLength: number;
    private unsubscribeMessage: (() => void) | undefined;
    private unsubscribeCardAction: (() => void) | undefined;
    private readonly backgroundTasks = new Set<Promise<void>>();
    private readonly pendingOpenBugs = new Set<number>();
    private readonly pendingContinueBugs = new Set<number>();

    constructor(private readonly config: FeishuRouterConfig) {
        this.maxCardMarkdownLength =
            config.maxCardMarkdownLength ?? DEFAULT_MAX_CARD_MARKDOWN_LENGTH;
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
        if (event.chatType === 'p2p') {
            this.rememberP2pSenderTarget(event);
        }
        const parsed = parseFeishuCommand(event);

        if (parsed.kind === 'ignored') {
            log.debug(`Ignoring non-p2p Feishu message ${event.messageId} (chatType=${event.chatType})`);
            return;
        }

        if (parsed.kind === 'invalid') {
            const bugUrl =
                parsed.bugId !== undefined ? this.resolveBugUrl(parsed.bugId) : undefined;
            const card = buildFormatErrorCard(
                () => this.config.notification.createCard(),
                parsed,
                bugUrl,
            );
            await this.config.notification.replyCard(event.messageId, card);
            return;
        }

        switch (parsed.kind) {
            case 'help':
                await this.config.notification.replyCard(
                    event.messageId,
                    buildHelpCard(() => this.config.notification.createCard()),
                );
                return;
            case 'list':
                this.handleListCommand(event, parsed.filter);
                return;
            case 'bug_status':
                this.handleBugStatusCommand(event, parsed.bugId);
                return;
            case 'analysis':
                await this.handleAnalysisCommand(event, parsed.bugId);
                return;
            case 'force':
                await this.handleForceCommand(event, parsed.bugId);
                return;
            case 'close':
                await this.handleCloseCommand(event, parsed.bugId);
                return;
            case 'prompt':
                await this.handlePromptCommand(event, parsed.bugId, parsed.prompt);
                return;
        }
    }

    private handleListCommand(event: MessageEvent, filter?: FeishuBugListFilter): void {
        this.enqueueBackground(event, async () => {
            const sessions = this.config.store.listSessions?.() ?? [];
            const sessionById = new Map<BugId, BugSessionRecord>();
            for (const s of sessions) {
                sessionById.set(s.bugId, s);
            }

            let zentaoBugs: ZenTaoBugListItem[] = [];
            let zenTaoTotalCount: number | undefined;
            let zenTaoWarning: string | undefined;

            if (!this.config.zentao) {
                zenTaoWarning = '未配置禅道查询接口';
            } else {
                try {
                    zentaoBugs = await this.config.zentao.getAllBugs();
                    zenTaoTotalCount = zentaoBugs.length;
                } catch (err) {
                    zenTaoWarning = err instanceof Error ? err.message : String(err);
                }
            }

            const assignedById = new Map<BugId, ZenTaoBugListItem>();
            for (const item of zentaoBugs) {
                if (!assignedById.has(item.id)) {
                    assignedById.set(item.id, item);
                }
            }

            const counts: BugStatusCounts = {
                pendingTracker: 0,
                analyzing: 0,
                active: 0,
                force: 0,
                failed: 0,
                closed: 0,
                forceClosed: 0,
            };

            for (const s of sessions) {
                switch (s.status) {
                    case 'analyzing':
                        counts.analyzing += 1;
                        break;
                    case 'active':
                        counts.active += 1;
                        break;
                    case 'force':
                        counts.force += 1;
                        break;
                    case 'failed':
                        counts.failed += 1;
                        break;
                    case 'closed':
                        counts.closed += 1;
                        break;
                    case 'force_closed':
                        counts.forceClosed += 1;
                        break;
                }
            }

            const assignedEntries: BugListEntryView[] = [];
            for (const item of assignedById.values()) {
                const session = sessionById.get(item.id);
                if (!session) {
                    counts.pendingTracker += 1;
                }
                assignedEntries.push({
                    bugId: item.id,
                    title: session?.title ?? item.title,
                    url: this.resolveBugUrl(item.id),
                    inZenTaoAssigned: true,
                    zentaoStatus: item.status ?? session?.zentaoStatus,
                    assignedTo: item.assignedTo ?? session?.assignedTo,
                    localStatus: session?.status,
                    triggerSource: session?.triggerSource,
                    initialStopReason: session?.initialStopReason,
                    updatedAt: session?.updatedAt,
                });
            }

            const localOnlyActiveEntries: BugListEntryView[] = [];
            const localOnlyClosedEntries: BugListEntryView[] = [];
            for (const session of sessions) {
                if (assignedById.has(session.bugId)) {
                    continue;
                }
                const entry: BugListEntryView = {
                    bugId: session.bugId,
                    title: session.title,
                    url: this.resolveBugUrl(session.bugId),
                    inZenTaoAssigned: false,
                    zentaoStatus: session.zentaoStatus,
                    assignedTo: session.assignedTo,
                    localStatus: session.status,
                    triggerSource: session.triggerSource,
                    initialStopReason: session.initialStopReason,
                    updatedAt: session.updatedAt,
                };
                if (session.status === 'closed' || session.status === 'force_closed') {
                    localOnlyClosedEntries.push(entry);
                } else {
                    localOnlyActiveEntries.push(entry);
                }
            }

            const matchesFilter = (entry: BugListEntryView): boolean => {
                if (filter === 'active') {
                    return (
                        entry.localStatus === 'analyzing' ||
                        entry.localStatus === 'active' ||
                        entry.localStatus === 'force'
                    );
                }
                if (filter === 'failed') {
                    return entry.localStatus === 'failed';
                }
                if (filter === 'closed') {
                    return (
                        entry.localStatus === 'closed' || entry.localStatus === 'force_closed'
                    );
                }
                return true;
            };

            let sections: BugListSection[];
            if (filter === 'active' || filter === 'failed' || filter === 'closed') {
                const heading =
                    filter === 'active'
                        ? '活跃与分析中会话'
                        : filter === 'failed'
                          ? '分析失败会话'
                          : '已关闭历史记录';
                const allMerged = [
                    ...assignedEntries,
                    ...localOnlyActiveEntries,
                    ...localOnlyClosedEntries,
                ].filter(matchesFilter);
                sections = [{ heading, entries: allMerged }];
            } else if (filter === 'all') {
                sections = [
                    { heading: '禅道指派中', entries: assignedEntries },
                    { heading: '本地未指派活跃与失败会话', entries: localOnlyActiveEntries },
                    { heading: '本地已关闭历史记录', entries: localOnlyClosedEntries },
                ];
            } else {
                sections = [
                    { heading: '禅道指派中', entries: assignedEntries },
                    { heading: '本地未指派活跃与失败会话', entries: localOnlyActiveEntries },
                ];
            }

            const card = buildBugListCard(() => this.config.notification.createCard(), {
                ...(filter !== undefined && { filter }),
                counts,
                ...(zenTaoTotalCount !== undefined && { zenTaoTotalCount }),
                ...(zenTaoWarning !== undefined && { zenTaoWarning }),
                sections,
                maxMarkdownLength: this.maxCardMarkdownLength,
            });
            await this.config.notification.replyCard(event.messageId, card);
        });
    }

    private handleBugStatusCommand(event: MessageEvent, bugId: BugId): void {
        this.enqueueBackground(event, async () => {
            const session = this.config.store.getSession(bugId);
            let detail: ZenTaoBugDetailData | undefined;
            let zentaoWarning: string | undefined;

            if (!this.config.zentao) {
                zentaoWarning = '未配置禅道查询接口';
            } else {
                try {
                    detail = await this.config.zentao.getBugDetail(bugId);
                } catch (err) {
                    zentaoWarning = err instanceof Error ? err.message : String(err);
                }
            }

            const reportStatusLabel = await this.resolveLocalReportStatusLabel(session);
            const bugUrl = this.resolveBugUrl(bugId);
            const bugTitle = detail?.bug.title ?? session?.title;

            if (!session && !detail) {
                const card = buildSingleBugStatusCard(() => this.config.notification.createCard(), {
                    bugId,
                    color: 'orange',
                    ...(bugUrl !== undefined && { bugUrl }),
                    ...(zentaoWarning !== undefined && { zentaoWarning }),
                    fields: [{ label: '本地会话', value: '未创建' }],
                    detailLines: [
                        `未找到 Bug #${bugId} 的本地会话记录。`,
                        `可发送 /${bugId} analysis 拉取禅道并开启分析，或 /${bugId} force 强制分析。`,
                    ],
                });
                await this.config.notification.replyCard(event.messageId, card);
                return;
            }

            const zentaoStatusText = detail?.bug.status ?? session?.zentaoStatus ?? '未知';
            const assigneeText = detail?.bug.assignedTo ?? session?.assignedTo;
            const localStatusText = session?.status ?? '未创建';

            const fields: BugCardField[] = [
                { label: '禅道状态', value: zentaoStatusText },
                { label: '本地会话', value: localStatusText },
                ...(assigneeText ? [{ label: '指派人', value: assigneeText }] : []),
                ...(session ? [{ label: '触发来源', value: session.triggerSource }] : []),
                { label: '报告状态', value: reportStatusLabel },
            ];

            const detailLines: string[] = [];
            if (!session) {
                detailLines.push(
                    `当前仅在禅道中查到 Bug #${bugId}，本地尚未创建分析会话。`,
                    `可发送 /${bugId} analysis 开始分析（或 /${bugId} force 强制分析）。`,
                );
            } else {
                if (session.branchName) {
                    detailLines.push(`- 分析分支：${session.branchName}`);
                }
                if (session.worktreePath) {
                    detailLines.push(`- 工作区：${session.worktreePath}`);
                }
                if (session.bugLogDir) {
                    detailLines.push(`- BugLog 目录：${session.bugLogDir}`);
                }
                if (session.errorMessage) {
                    detailLines.push(`- 最近错误：${session.errorMessage}`);
                }
                detailLines.push(
                    `- 更新时间：${formatLocalTimestamp(session.updatedAt, true)}`,
                );
                if (session.closedAt) {
                    detailLines.push(
                        `- 关闭时间：${formatLocalTimestamp(session.closedAt, true)}`,
                    );
                }
            }

            const color: CardColorTheme = zentaoWarning
                ? 'orange'
                : session?.status === 'failed'
                  ? 'red'
                  : session?.status === 'active' || session?.status === 'force'
                    ? 'green'
                    : session?.status === 'analyzing'
                      ? 'blue'
                      : 'grey';

            const footerNote =
                session?.status === 'active' || session?.status === 'force'
                    ? `可发送 /${bugId} 你的问题 追问，或 /${bugId} close 关闭会话`
                    : session
                      ? `可发送 /${bugId} analysis 重试，或 /${bugId} force 强制开启`
                      : `可发送 /${bugId} analysis 开启分析，或 /status 查看全部状态`;

            const card = buildSingleBugStatusCard(() => this.config.notification.createCard(), {
                bugId,
                color,
                ...(bugTitle !== undefined && { bugTitle }),
                ...(bugUrl !== undefined && { bugUrl }),
                ...(zentaoWarning !== undefined && { zentaoWarning }),
                fields,
                detailLines,
                footerNote,
            });
            await this.config.notification.replyCard(event.messageId, card);
        });
    }

    private async resolveLocalReportStatusLabel(
        session: BugSessionRecord | undefined,
    ): Promise<string> {
        if (!session?.bugLogDir) {
            return '未生成';
        }
        try {
            await access(path.join(session.bugLogDir, 'report.md'));
        } catch {
            return '文件缺失';
        }
        if (session.initialStopReason && session.initialStopReason !== 'end_turn') {
            return `中断（${session.initialStopReason}）`;
        }
        return '已完成';
    }

    private resolveBugUrl(bugId: BugId | number): string | undefined {
        if (this.config.formatBugUrl) {
            return this.config.formatBugUrl(bugId);
        }
        return buildZenTaoBugUrl(this.config.zentaoBaseUrl, bugId);
    }

    private async handleAnalysisCommand(event: MessageEvent, bugId: BugId): Promise<void> {
        const session = this.config.store.getSession(bugId);

        if (session?.status === 'analyzing' || this.pendingOpenBugs.has(bugId)) {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: `Bug #${bugId} 正在分析中，请稍候完成后再查看结果或发起对话。`,
            });
            return;
        }

        if (session?.status === 'active' || session?.status === 'force') {
            await this.replyAlreadyAnalyzedCard(event.messageId, session);
            return;
        }

        if (session?.status === 'closed' || session?.status === 'force_closed') {
            await this.replyClosedCard(
                event.messageId,
                session,
                `该 Bug 会话已关闭，默认不重新开启分析。如需强行重新分析，请发送 /${bugId} force。`,
            );
            return;
        }

        this.pendingOpenBugs.add(bugId);
        try {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: '已收到分析指令，正在核对禅道状态并准备分析，请稍候...',
            });
        } catch (err) {
            this.pendingOpenBugs.delete(bugId);
            throw err;
        }

        this.enqueueBackground(event, async () => {
            const replyTarget = { messageId: event.messageId, chatId: event.chatId };
            let outcome: OpenSessionResult;
            try {
                outcome = await this.config.sessionManager.openSession(bugId, {
                    source: 'feishu',
                    mode: 'normal',
                    skipIfZenTaoTerminal: true,
                    replyTarget,
                });
            } catch (err) {
                if (this.isAbortedError(err)) {
                    log.info(`Analysis aborted for bug ${bugId}`);
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                const latestSession = this.config.store.getSession(bugId);
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'red',
                    bugTitle: latestSession?.title ?? session?.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `分析失败：${message}`,
                    footerNote: `可发送 /${bugId} analysis 重试，或 /${bugId} force 强制重新分析`,
                });
                return;
            } finally {
                this.pendingOpenBugs.delete(bugId);
            }

            if (outcome.action === 'skipped_terminal') {
                const detail = outcome.zentaoDetail.bug;
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'grey',
                    bugTitle: detail.title,
                    headerTags: [{ text: '已跳过', color: 'neutral' }],
                    markdown: `该 Bug 在禅道中已处于 ${detail.status} 状态，无需进入分析步骤（未写入本地会话数据库）。如需强制分析，可发送 /${bugId} force。`,
                });
                return;
            }

            if (outcome.action === 'reused') {
                this.recordFeishuBinding(event, bugId);
                await this.replyForReusedSession(event.messageId, outcome.session);
                return;
            }

            this.recordFeishuBinding(event, bugId);
            await this.replyOpenCompletionCard(event.messageId, outcome, 'normal');
        });
    }

    private async handleForceCommand(event: MessageEvent, bugId: BugId): Promise<void> {
        const session = this.config.store.getSession(bugId);

        if (session?.status === 'analyzing' || this.pendingOpenBugs.has(bugId)) {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'red',
                bugTitle: session?.title,
                headerTags: [{ text: '分析中', color: 'blue' }],
                markdown: `Bug #${bugId} 当前正在初始分析中，禁止执行 force 强制开启。请等待分析完成，或发送 /${bugId} close 强行中断。`,
            });
            return;
        }

        if (session?.status === 'force') {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'green',
                bugTitle: session.title,
                headerTags: [{ text: '已锁定', color: 'orange' }],
                bugLogDir: session.bugLogDir,
                markdown: `已处于强制锁定状态，不会随禅道变更自动关闭；可直接发送 /${bugId} 你的问题 继续追问，或发送 /${bugId} close 关闭。`,
            });
            return;
        }

        if (session?.status === 'active') {
            try {
                const outcome = await this.config.sessionManager.forceOpenSession(bugId, {
                    source: 'feishu',
                });
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'green',
                    bugTitle: outcome.session.title,
                    headerTags: [{ text: '已锁定', color: 'orange' }],
                    bugLogDir: outcome.session.bugLogDir,
                    markdown: `已将 Bug #${bugId} 原地锁定（保留现有工作区与上下文），后续不会因禅道状态变化自动关闭，需发送 /${bugId} close 才会关闭。`,
                });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'red',
                    bugTitle: session.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `强制锁定失败：${message}`,
                });
            }
            return;
        }

        this.pendingOpenBugs.add(bugId);
        try {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: '已收到强制分析指令（force），正在绕过终态拦截并拉起分析，请稍候...',
            });
        } catch (err) {
            this.pendingOpenBugs.delete(bugId);
            throw err;
        }

        this.enqueueBackground(event, async () => {
            const replyTarget = { messageId: event.messageId, chatId: event.chatId };
            let outcome: ActiveOpenSessionResult;
            try {
                outcome = await this.config.sessionManager.forceOpenSession(bugId, {
                    source: 'feishu',
                    replyTarget,
                });
            } catch (err) {
                if (this.isAbortedError(err)) {
                    log.info(`Force-open aborted for bug ${bugId}`);
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                const latestSession = this.config.store.getSession(bugId);
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'red',
                    bugTitle: latestSession?.title ?? session?.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `强制分析失败：${message}`,
                });
                return;
            } finally {
                this.pendingOpenBugs.delete(bugId);
            }

            if (outcome.action === 'promoted') {
                this.recordFeishuBinding(event, bugId);
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'green',
                    bugTitle: outcome.session.title,
                    headerTags: [{ text: '已锁定', color: 'orange' }],
                    bugLogDir: outcome.session.bugLogDir,
                    markdown: `已将 Bug #${bugId} 锁定，后续需发送 /${bugId} close 才会关闭。`,
                });
                return;
            }

            if (outcome.action === 'reused') {
                this.recordFeishuBinding(event, bugId);
                await this.replyForReusedSession(event.messageId, outcome.session);
                return;
            }

            this.recordFeishuBinding(event, bugId);
            await this.replyOpenCompletionCard(event.messageId, outcome, 'force');
        });
    }

    private async handleCloseCommand(event: MessageEvent, bugId: BugId): Promise<void> {
        const result = await this.config.sessionManager.forceCloseSession(bugId);

        if (!result.closed) {
            if (result.session?.status === 'force_closed') {
                await this.replyClosedCard(
                    event.messageId,
                    result.session,
                    `Bug #${bugId} 已处于 force_closed 状态，后台 Poller 不会自动拉起。如需重开请发送 /${bugId} force。`,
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

        await this.replyClosedCard(event.messageId, result.session, note);
    }

    private async handlePromptCommand(
        event: MessageEvent,
        bugId: BugId,
        prompt: string,
    ): Promise<void> {
        const session = this.config.store.getSession(bugId);

        if (session?.status === 'analyzing' || this.pendingOpenBugs.has(bugId)) {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'blue',
                bugTitle: session?.title,
                markdown: `Bug #${bugId} 正在进行初始分析，请稍候完成后再发送对话问题。`,
            });
            return;
        }

        if (!session) {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'orange',
                markdown: `Bug #${bugId} 尚未开始分析，请先发送 /${bugId} analysis（或 /${bugId} force）。`,
            });
            return;
        }

        if (session.status === 'closed' || session.status === 'force_closed') {
            await this.replyClosedCard(
                event.messageId,
                session,
                `Bug #${bugId} 会话已关闭（当前状态：${session.status}），无法继续对话。如需重新分析请发送 /${bugId} force。`,
            );
            return;
        }

        if (session.status === 'failed') {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'orange',
                bugTitle: session.title,
                headerTags: [{ text: '失败', color: 'red' }],
                markdown: `上次分析失败${session.errorMessage ? `（${session.errorMessage}）` : ''}，无法继续追问。`,
                footerNote: `请先发送 /${bugId} analysis 重试，或 /${bugId} force 强制重新分析`,
            });
            return;
        }

        this.enqueueBackground(event, async () => {
            const replyTarget = { messageId: event.messageId, chatId: event.chatId };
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
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'red',
                    bugTitle: session.title,
                    markdown: `对话执行失败：${message}`,
                });
                return;
            }

            await this.replyPromptTurnCard(event.messageId, turn);
        });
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
            return this.handleContinueAction(event, value);
        }

        return undefined;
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

        if (this.pendingOpenBugs.has(bugId) || this.pendingContinueBugs.has(bugId)) {
            return {
                toast: {
                    type: 'info',
                    content: '正在继续分析中，请稍候...',
                },
            };
        }

        this.pendingContinueBugs.add(bugId);
        const progressCard = this.createBugCardPayload({
            bugId,
            color: 'blue',
            bugTitle: session.title,
            headerTags: [{ text: '分析中', color: 'blue' }],
            bugLogDir: session.bugLogDir,
            markdown: '正在后台继续分析，请稍候...',
        });

        const syntheticEvent: MessageEvent = {
            messageId: event.messageId ?? `card_continue_${bugId}`,
            chatId: event.chatId ?? this.resolveBindingChatId(bugId) ?? '',
            chatType: 'p2p',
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
                const turn = await this.config.sessionManager.promptSession(
                    bugId,
                    '请接着刚才中断的地方继续完成分析，并直接输出完整根因结论。',
                    { mode: 'resume_analysis', replyTarget },
                );
                await this.sendFollowUpCard(event.messageId, syntheticEvent.chatId, turn);
            } catch (err) {
                if (this.isAbortedError(err)) {
                    log.info(`Continue analysis aborted for bug ${bugId}`);
                    return;
                }
                const message = err instanceof Error ? err.message : String(err);
                await this.sendCardWithFallback(event.messageId, syntheticEvent.chatId, {
                    bugId,
                    color: 'red',
                    bugTitle: session.title,
                    headerTags: [{ text: '失败', color: 'red' }],
                    markdown: `继续分析失败：${message}`,
                });
            } finally {
                this.pendingContinueBugs.delete(bugId);
            }
        });

        return {
            toast: {
                type: 'info',
                content: '已开始继续分析...',
            },
            card: {
                type: 'raw',
                data: progressCard.build(),
            },
        };
    }

    private async replyPromptTurnCard(
        messageId: string,
        turn: PromptSessionResult,
    ): Promise<void> {
        const card = this.buildPromptCard(turn);
        await this.config.notification.replyCard(messageId, card);
    }

    private async sendFollowUpCard(
        messageId: string | undefined,
        chatId: string,
        turn: PromptSessionResult,
    ): Promise<void> {
        const card = this.buildPromptCard(turn);

        if (messageId) {
            try {
                await this.config.notification.replyCard(messageId, card);
                return;
            } catch (err) {
                if (!chatId || !this.config.notification.sendCard) {
                    throw err;
                }
            }
        }
        if (chatId && this.config.notification.sendCard) {
            await this.config.notification.sendCard({ type: 'chat_id', id: chatId }, card);
        }
    }

    private async sendCardWithFallback(
        messageId: string | undefined,
        chatId: string,
        options: Parameters<typeof buildBugCard>[1],
    ): Promise<void> {
        const card = this.createBugCardPayload(options);

        if (messageId) {
            try {
                await this.config.notification.replyCard(messageId, card);
                return;
            } catch (err) {
                if (!chatId || !this.config.notification.sendCard) {
                    throw err;
                }
            }
        }
        if (chatId && this.config.notification.sendCard) {
            await this.config.notification.sendCard({ type: 'chat_id', id: chatId }, card);
        }
    }

    private buildPromptCard(turn: PromptSessionResult): CardBuilder {
        const bugId = turn.session.bugId;
        const stopReason = turn.promptResult.stopReason;
        const isInterrupted = stopReason !== 'end_turn';
        const rawText = turn.promptResult.text.trim();
        const normalizedText =
            rawText.length > 0 ? extractFinalResponseFromPromptResult(turn.promptResult) : '';
        const fullMarkdown =
            normalizedText.length > 0
                ? normalizedText
                : isInterrupted
                  ? '本轮分析在输出正文前被中断。'
                  : 'Agent 本轮未返回文本内容。';

        const presentation = buildCardReportPresentation(fullMarkdown);
        const headerTags: BugCardHeaderTag[] = [];
        if (isInterrupted) {
            headerTags.push({ text: '已中断', color: 'orange' });
        } else if (turn.session.status === 'force') {
            headerTags.push({ text: '已锁定', color: 'orange' });
        }

        const buttons: BugCardButton[] = isInterrupted
            ? [
                  {
                      text: '继续分析',
                      type: 'primary',
                      value: {
                          kind: CONTINUE_ANALYSIS_ACTION_KIND,
                          bugId,
                      },
                  },
              ]
            : [];

        return this.createBugCardPayload({
            bugId,
            color: isInterrupted ? 'orange' : 'blue',
            bugTitle: turn.session.title,
            ...(headerTags.length > 0 && { headerTags }),
            bugLogDir: turn.session.bugLogDir,
            markdown: presentation.leadMarkdown,
            ...(presentation.collapsible &&
                presentation.detailMarkdown !== undefined && {
                    collapsiblePanel: {
                        title: presentation.panelTitle ?? '查看详细报告',
                        markdown: presentation.detailMarkdown,
                        expanded: false,
                    },
                }),
            ...(buttons.length > 0 && { buttons }),
            ...(isInterrupted && {
                footerNote: `分析未完成，上下文已保留，可点击「继续分析」或发送 /${bugId} close 重开`,
            }),
        });
    }

    private buildOpenCompletionCard(
        outcome: {
            session: BugSessionRecord;
            promptResult?:
                | {
                      text: string;
                      stopReason: string;
                      updates?: readonly SessionUpdate[] | undefined;
                  }
                | undefined;
        },
        mode: 'normal' | 'force',
    ): CardBuilder {
        const bugId = outcome.session.bugId;
        const stopReason = outcome.promptResult?.stopReason;
        const isInterrupted = stopReason !== undefined && stopReason !== 'end_turn';
        const rawText = outcome.promptResult?.text?.trim() ?? '';
        const normalizedPrompt =
            outcome.promptResult && rawText.length > 0
                ? extractFinalResponseFromPromptResult(outcome.promptResult)
                : '';
        const storedSummary = outcome.session.summary?.trim() ?? '';
        const normalizedSummary =
            storedSummary.length > 0 ? normalizeRcaReportMarkdown(storedSummary) || storedSummary : '';
        const fullMarkdown =
            normalizedPrompt.length > 0
                ? normalizedPrompt
                : normalizedSummary.length > 0
                  ? normalizedSummary
                  : isInterrupted
                    ? '本轮分析在输出正文前被中断。'
                    : mode === 'force'
                      ? '强制分析已完成。'
                      : '初始分析已完成。';

        const presentation = buildCardReportPresentation(fullMarkdown);
        const headerTags: BugCardHeaderTag[] = [];
        if (isInterrupted) {
            headerTags.push({ text: '已中断', color: 'orange' });
        } else if (mode === 'force' || outcome.session.status === 'force') {
            headerTags.push({ text: '已锁定', color: 'orange' });
        }

        const footerNote = isInterrupted
            ? `分析未完成，上下文已保留，可点击「继续分析」或发送 /${bugId} close 重开`
            : `发送 /${bugId} 你的问题 可继续追问`;

        const buttons: BugCardButton[] = isInterrupted
            ? [
                  {
                      text: '继续分析',
                      type: 'primary',
                      value: {
                          kind: CONTINUE_ANALYSIS_ACTION_KIND,
                          bugId,
                      },
                  },
              ]
            : [];

        return this.createBugCardPayload({
            bugId,
            color: isInterrupted ? 'orange' : 'green',
            bugTitle: outcome.session.title,
            ...(headerTags.length > 0 && { headerTags }),
            bugLogDir: outcome.session.bugLogDir,
            markdown: presentation.leadMarkdown,
            ...(presentation.collapsible &&
                presentation.detailMarkdown !== undefined && {
                    collapsiblePanel: {
                        title: presentation.panelTitle ?? '查看详细报告',
                        markdown: presentation.detailMarkdown,
                        expanded: false,
                    },
                }),
            ...(buttons.length > 0 && { buttons }),
            footerNote,
        });
    }

    private async replyOpenCompletionCard(
        messageId: string,
        outcome: {
            session: BugSessionRecord;
            promptResult?: { text: string; stopReason: string } | undefined;
        },
        mode: 'normal' | 'force',
    ): Promise<void> {
        await this.config.notification.replyCard(
            messageId,
            this.buildOpenCompletionCard(outcome, mode),
        );
    }

    /**
     * Proactively pushes an expandable RCA completion card when background poller opens or reopens a bug.
     */
    async notifyPollerOpenResult(outcome: PollerOpenNotificationOutcome): Promise<void> {
        await this.sendProactiveBugCard(
            outcome.session.bugId,
            this.buildOpenCompletionCard(outcome, 'normal'),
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
        const card = this.createBugCardPayload({
            bugId: info.bugId,
            color: 'red',
            bugTitle: info.title,
            headerTags: [{ text: '失败', color: 'red' }],
            markdown: `后台自动分析失败：${info.errorMessage}`,
            footerNote: `可发送 /${info.bugId} analysis 重试，或 /${info.bugId} force 强制分析`,
        });
        await this.sendProactiveBugCard(info.bugId, card);
    }

    /**
     * Proactively notifies Feishu when background poller closes an active session after ZenTao status changes.
     */
    async notifyPollerClosed(info: {
        session: BugSessionRecord;
        zentaoStatus: string;
        assignedTo?: string | undefined;
    }): Promise<void> {
        const assigneeText = info.assignedTo ? `，当前指派给 ${info.assignedTo}` : '';
        const card = this.createBugCardPayload({
            bugId: info.session.bugId,
            color: 'grey',
            bugTitle: info.session.title,
            headerTags: [{ text: '已关闭', color: 'neutral' }],
            markdown: `后台同步检测到禅道状态已变更为 ${info.zentaoStatus}${assigneeText}，已自动关闭分析会话并清理工作区。`,
            footerNote: `如需重新分析，可发送 /${info.session.bugId} force`,
        });
        await this.sendProactiveBugCard(info.session.bugId, card);
    }

    private async replyAlreadyAnalyzedCard(
        messageId: string,
        session: BugSessionRecord,
    ): Promise<void> {
        const rawSummary = session.summary?.trim() ?? '';
        const summary =
            (rawSummary.length > 0 ? normalizeRcaReportMarkdown(rawSummary) || rawSummary : '') ||
            '暂无分析摘要。';
        const fullMarkdown = `Bug #${session.bugId} 已完成分析，无需重复分析。\n\n${summary}`;
        const presentation = buildCardReportPresentation(fullMarkdown);
        const headerTags: BugCardHeaderTag[] =
            session.status === 'force' ? [{ text: '已锁定', color: 'orange' }] : [];

        await this.replyWithBugCard(messageId, {
            bugId: session.bugId,
            color: 'green',
            bugTitle: session.title,
            ...(headerTags.length > 0 && { headerTags }),
            bugLogDir: session.bugLogDir,
            markdown: presentation.leadMarkdown,
            ...(presentation.collapsible &&
                presentation.detailMarkdown !== undefined && {
                    collapsiblePanel: {
                        title: presentation.panelTitle ?? '查看详细报告',
                        markdown: presentation.detailMarkdown,
                        expanded: false,
                    },
                }),
            footerNote: `发送 /${session.bugId} 你的问题 可继续追问`,
        });
    }

    private resolveBindingChatId(bugId: BugId): string | undefined {
        const bindings = this.config.store.listFeishuBindingsByBugId?.(bugId) ?? [];
        const latest = bindings[bindings.length - 1];
        return latest?.chatId;
    }

    private async replyClosedCard(
        messageId: string,
        session: BugSessionRecord,
        note: string,
    ): Promise<void> {
        const headerTags: BugCardHeaderTag[] = [
            {
                text: session.status === 'force_closed' ? '已强制关闭' : '已关闭',
                color: 'neutral',
            },
        ];

        let collapsiblePanel:
            | { title: string; markdown: string; expanded: boolean }
            | undefined;
        if (session.summary && session.summary.trim().length > 0) {
            const formattedSummary =
                formatMarkdownForFeishuCardV2(
                    normalizeRcaReportMarkdown(session.summary) || session.summary,
                ) || session.summary.replace(/`+/g, '');
            if (formattedSummary.trim().length > 0) {
                collapsiblePanel = {
                    title: '查看历史分析摘要',
                    markdown: formattedSummary,
                    expanded: false,
                };
            }
        }

        await this.replyWithBugCard(messageId, {
            bugId: session.bugId,
            color: 'grey',
            bugTitle: session.title,
            headerTags,
            bugLogDir: session.bugLogDir,
            markdown: note,
            ...(collapsiblePanel !== undefined && { collapsiblePanel }),
        });
    }

    private async replyForReusedSession(
        messageId: string,
        session: BugSessionRecord,
    ): Promise<void> {
        if (session.status === 'active' || session.status === 'force') {
            await this.replyAlreadyAnalyzedCard(messageId, session);
            return;
        }
        if (session.status === 'closed' || session.status === 'force_closed') {
            await this.replyClosedCard(
                messageId,
                session,
                `Bug #${session.bugId} 已处于 ${session.status} 状态。`,
            );
            return;
        }
        await this.replyWithBugCard(messageId, {
            bugId: session.bugId,
            color: 'blue',
            bugTitle: session.title,
            markdown: `Bug #${session.bugId} 当前状态为 ${session.status}，请稍候。`,
        });
    }

    private createBugCardPayload(options: Parameters<typeof buildBugCard>[1]): CardBuilder {
        const bugUrl = options.bugUrl ?? this.resolveBugUrl(options.bugId);
        return buildBugCard(() => this.config.notification.createCard(), {
            ...options,
            ...(bugUrl !== undefined && { bugUrl }),
            ...(options.maxMarkdownLength === undefined && {
                maxMarkdownLength: this.maxCardMarkdownLength,
            }),
        });
    }

    private async replyWithBugCard(
        messageId: string,
        options: Parameters<typeof buildBugCard>[1],
    ): Promise<void> {
        await this.config.notification.replyCard(messageId, this.createBugCardPayload(options));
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
                `No Feishu destination available for proactive poller card on bug ${bugId}; configure feishu.defaultUserId (or send a direct message to the bot)`,
            );
            return;
        }
        const sent = await this.config.notification.sendCard(target, card);
        const boundChatId = sent.chatId ?? (target.type === 'chat_id' ? target.id : undefined);
        if (sent.messageId && boundChatId && this.config.store.bindFeishuMessage) {
            try {
                this.config.store.bindFeishuMessage({
                    messageId: sent.messageId,
                    chatId: boundChatId,
                    chatType: 'p2p',
                    bugId,
                });
            } catch (err) {
                log.debug(`Skipping Feishu binding update for proactive card on bug ${bugId}: ${String(err)}`);
            }
        }
    }

    private rememberP2pSenderTarget(event: MessageEvent): void {
        if (!this.config.store.saveDefaultFeishuTarget) {
            return;
        }
        const userId = event.sender?.userId?.trim();
        const openId = event.sender?.openId?.trim();
        const chatId = event.chatId.trim();
        const target: ReceiverTarget | undefined = userId
            ? { type: 'user_id', id: userId }
            : openId
              ? { type: 'open_id', id: openId }
              : chatId
                ? { type: 'chat_id', id: chatId }
                : undefined;
        if (!target) {
            return;
        }
        try {
            this.config.store.saveDefaultFeishuTarget(target);
            log.info(
                `Feishu p2p sender detected (chatId=${chatId}, userId=${userId || 'none'}, openId=${openId || 'none'}); default target=${target.type}:${target.id}`,
            );
        } catch (err) {
            log.debug(`Failed saving default Feishu p2p target: ${String(err)}`);
        }
    }

    private recordFeishuBinding(event: MessageEvent, bugId: BugId): void {
        if (!this.config.store.bindFeishuMessage) {
            return;
        }
        try {
            this.config.store.bindFeishuMessage({
                messageId: event.messageId,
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

    private enqueueBackground(event: MessageEvent, work: () => Promise<void>): void {
        const task = (async () => {
            try {
                await work();
            } catch (err) {
                log.error(
                    `Unhandled FeishuRouter background error for message ${event.messageId}: ${String(err)}`,
                );
                this.config.onBackgroundError?.(err, event);
            }
        })();

        this.backgroundTasks.add(task);
        void task.finally(() => {
            this.backgroundTasks.delete(task);
        });
    }
}
