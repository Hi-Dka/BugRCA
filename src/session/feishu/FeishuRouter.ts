import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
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
    formatMarkdownForFeishuCard,
    normalizeRcaReportMarkdown,
    stripReportFileHeader,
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
    type BugListEntryView,
    type BugListSection,
    type BugStatusCounts,
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    buildBriefReportSummary,
    buildBugCard,
    buildBugListCard,
    buildFormatErrorCard,
    buildHelpCard,
    buildSingleBugStatusCard,
    buildZenTaoBugUrl,
} from './cardFormatter';
import { parseFeishuCommand } from './commandParser';
import { type FeishuBugListFilter, type FeishuRouterConfig } from './types';

const log = logger.tag('FeishuRouter');

const REPORT_TOGGLE_ACTION_KIND = 'bugrca_report_toggle';
const CONTINUE_ANALYSIS_ACTION_KIND = 'bugrca_continue';
const MAX_CACHED_REPORTS = 200;

interface ReportCardSnapshot {
    reportId: string;
    bugId: BugId;
    bugTitle?: string | undefined;
    color: CardColorTheme;
    fields: readonly BugCardField[];
    bugLogDir?: string | undefined;
    fullMarkdown: string;
    briefMarkdown: string;
    collapsible: boolean;
    footerNote?: string | undefined;
    showContinueButton: boolean;
}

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
    private readonly reportSnapshots = new Map<string, ReportCardSnapshot>();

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
                    `- 更新时间：${session.updatedAt.slice(0, 19).replace('T', ' ')}`,
                );
                if (session.closedAt) {
                    detailLines.push(
                        `- 关闭时间：${session.closedAt.slice(0, 19).replace('T', ' ')}`,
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
                    ? `可发送 /${bugId} <问题> 追问，或 /${bugId} close 关闭会话`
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
                    markdown: `分析失败：${message}\n\n可发送 /${bugId} analysis 重试，或发送 /${bugId} force 强制重新分析。`,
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
                    fields: [{ label: '禅道状态', value: detail.status }],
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
                markdown: `Bug #${bugId} 当前正在初始分析中，禁止执行 force 强制开启。请等待分析完成，或发送 /${bugId} close 强行中断。`,
            });
            return;
        }

        if (session?.status === 'force') {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'green',
                bugTitle: session.title,
                fields: [{ label: '会话状态', value: 'force' }],
                bugLogDir: session.bugLogDir,
                markdown: `Bug #${bugId} 当前已处于 force 锁定状态，可直接发送 /${bugId} <问题> 对话；如需关闭请发送 /${bugId} close。`,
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
                    fields: [{ label: '会话状态', value: outcome.session.status }],
                    bugLogDir: outcome.session.bugLogDir,
                    markdown: `已将 Bug #${bugId} 原地锁定为 force 状态（保留现有工作区与 Agent 上下文）。后续不会因禅道状态变化自动关闭，需显式发送 /${bugId} close 才会关闭。`,
                });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                await this.replyWithBugCard(event.messageId, {
                    bugId,
                    color: 'red',
                    bugTitle: session.title,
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
                    fields: [{ label: '会话状态', value: outcome.session.status }],
                    bugLogDir: outcome.session.bugLogDir,
                    markdown: `已将 Bug #${bugId} 锁定为 force 状态。`,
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
                fields: [{ label: '会话状态', value: 'failed' }],
                markdown: `Bug #${bugId} 上次分析失败${session.errorMessage ? `（${session.errorMessage}）` : ''}，请先发送 /${bugId} analysis 重试或 /${bugId} force 强制重新分析。`,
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
     * Handles interactive report-card actions (`bugrca_report_toggle` and `bugrca_continue`).
     */
    async handleCardAction(event: CardActionEvent): Promise<Record<string, unknown> | undefined> {
        const value = event.actionValue;
        if (!value) {
            return undefined;
        }

        const kind = value['kind'];
        if (kind === REPORT_TOGGLE_ACTION_KIND) {
            return this.handleReportToggleAction(value);
        }
        if (kind === CONTINUE_ANALYSIS_ACTION_KIND) {
            return this.handleContinueAction(event, value);
        }

        return undefined;
    }

    private async handleReportToggleAction(
        value: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        const reportId = typeof value['reportId'] === 'string' ? value['reportId'] : undefined;
        const expanded = value['expanded'] === true;
        const rawBugId = value['bugId'];

        let snapshot = reportId ? this.reportSnapshots.get(reportId) : undefined;
        if (!snapshot && typeof rawBugId === 'number') {
            snapshot = await this.rebuildFallbackSnapshot(rawBugId, reportId);
        }

        if (!snapshot) {
            return {
                toast: {
                    type: 'info',
                    content: '该历史报告已过期，请查看本地 BugLog/report.md',
                },
            };
        }

        const card = this.renderReportCard(snapshot, expanded);
        return {
            card: {
                type: 'raw',
                data: card.build(),
            },
        };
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
        const reportId = typeof value['reportId'] === 'string' ? value['reportId'] : undefined;
        const snapshot = reportId ? this.reportSnapshots.get(reportId) : undefined;
        let updatedCardData: Record<string, unknown> | undefined;
        if (snapshot) {
            const updatedSnapshot: ReportCardSnapshot = {
                ...snapshot,
                showContinueButton: false,
                footerNote: '⏳ 正在后台继续分析，请稍候...',
            };
            this.saveReportSnapshot(updatedSnapshot);
            updatedCardData = this.renderReportCard(
                updatedSnapshot,
                value['expanded'] === true,
            ).build() as unknown as Record<string, unknown>;
        }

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
            ...(updatedCardData !== undefined && {
                card: {
                    type: 'raw',
                    data: updatedCardData,
                },
            }),
        };
    }

    private async replyPromptTurnCard(
        messageId: string,
        turn: PromptSessionResult,
    ): Promise<void> {
        const snapshot = this.buildPromptSnapshot(turn);
        this.saveReportSnapshot(snapshot);
        const card = this.renderReportCard(snapshot, false);
        await this.config.notification.replyCard(messageId, card);
    }

    private async sendFollowUpCard(
        messageId: string | undefined,
        chatId: string,
        turn: PromptSessionResult,
    ): Promise<void> {
        const snapshot = this.buildPromptSnapshot(turn);
        this.saveReportSnapshot(snapshot);
        const card = this.renderReportCard(snapshot, false);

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
        const bugUrl = options.bugUrl ?? this.resolveBugUrl(options.bugId);
        const card = buildBugCard(() => this.config.notification.createCard(), {
            ...options,
            ...(bugUrl !== undefined && { bugUrl }),
            ...(options.maxMarkdownLength === undefined && {
                maxMarkdownLength: this.maxCardMarkdownLength,
            }),
        });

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

    private buildPromptSnapshot(turn: PromptSessionResult): ReportCardSnapshot {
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
                  ? '（本轮分析在输出正文前被中断）'
                  : '（Agent 本轮未返回文本内容）';

        const brief = buildBriefReportSummary(fullMarkdown);
        const footerNote = isInterrupted
            ? `⚠️ 本轮分析未完成（已中断），上下文已保留，可点击「继续分析」或发送 /${bugId} close 重开`
            : `可继续发送 /${bugId} <问题> 追问`;

        return {
            reportId: randomUUID(),
            bugId,
            bugTitle: turn.session.title,
            color: isInterrupted ? 'orange' : 'blue',
            fields: [{ label: '会话状态', value: turn.session.status }],
            bugLogDir: turn.session.bugLogDir,
            fullMarkdown,
            briefMarkdown: brief.summary,
            collapsible: brief.collapsible,
            footerNote,
            showContinueButton: isInterrupted,
        };
    }

    private buildOpenCompletionSnapshot(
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
    ): ReportCardSnapshot {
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
                    ? '（本轮分析在输出正文前被中断）'
                    : mode === 'force'
                      ? '强制分析已完成。'
                      : '初始分析已完成。';

        const brief = buildBriefReportSummary(fullMarkdown);
        const footerNote = isInterrupted
            ? `⚠️ 本轮分析未完成（已中断），上下文已保留，可点击「继续分析」或发送 /${bugId} close 重开`
            : mode === 'force'
              ? `会话已锁定（force）：可发送 /${bugId} <问题> 对话，发送 /${bugId} close 关闭`
              : `报告已保存至 report.md · 可发送 /${bugId} <问题> 继续追问，或 /${bugId} force 锁定`;

        const fields: BugCardField[] = [
            { label: '会话状态', value: outcome.session.status },
            ...(mode === 'normal' && outcome.session.zentaoStatus !== undefined
                ? [{ label: '禅道状态', value: outcome.session.zentaoStatus }]
                : []),
        ];

        return {
            reportId: randomUUID(),
            bugId,
            bugTitle: outcome.session.title,
            color: isInterrupted ? 'orange' : 'green',
            fields,
            bugLogDir: outcome.session.bugLogDir,
            fullMarkdown,
            briefMarkdown: brief.summary,
            collapsible: brief.collapsible,
            footerNote,
            showContinueButton: isInterrupted,
        };
    }

    private async replyOpenCompletionCard(
        messageId: string,
        outcome: {
            session: BugSessionRecord;
            promptResult?: { text: string; stopReason: string } | undefined;
        },
        mode: 'normal' | 'force',
    ): Promise<void> {
        const snapshot = this.buildOpenCompletionSnapshot(outcome, mode);
        this.saveReportSnapshot(snapshot);
        await this.config.notification.replyCard(
            messageId,
            this.renderReportCard(snapshot, false),
        );
    }

    /**
     * Proactively pushes an expandable RCA completion card when background poller opens or reopens a bug.
     */
    async notifyPollerOpenResult(outcome: PollerOpenNotificationOutcome): Promise<void> {
        const snapshot = this.buildOpenCompletionSnapshot(outcome, 'normal');
        this.saveReportSnapshot(snapshot);
        await this.sendProactiveBugCard(
            outcome.session.bugId,
            this.renderReportCard(snapshot, false),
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
            markdown: `后台自动分析失败：${info.errorMessage}\n\n可发送 /${info.bugId} analysis 重试，或发送 /${info.bugId} force 强制重新分析。`,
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
            fields: [
                { label: '会话状态', value: info.session.status },
                { label: '禅道状态', value: info.zentaoStatus },
            ],
            markdown: `后台同步检测到禅道状态已变更为 ${info.zentaoStatus}${assigneeText}，已自动关闭 Bug #${info.session.bugId} 的分析会话并清理工作区。如需强制保留，可发送 /${info.session.bugId} force。`,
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
            '（暂无分析摘要）';
        const fullMarkdown = `Bug #${session.bugId} 已完成分析，无需重复分析。\n\n${summary}`;
        const brief = buildBriefReportSummary(fullMarkdown);

        const snapshot: ReportCardSnapshot = {
            reportId: randomUUID(),
            bugId: session.bugId,
            bugTitle: session.title,
            color: 'green',
            fields: [{ label: '会话状态', value: session.status }],
            bugLogDir: session.bugLogDir,
            fullMarkdown,
            briefMarkdown: brief.summary,
            collapsible: brief.collapsible,
            footerNote: `可继续发送 /${session.bugId} <问题> 追问`,
            showContinueButton: false,
        };
        this.saveReportSnapshot(snapshot);
        await this.config.notification.replyCard(
            messageId,
            this.renderReportCard(snapshot, false),
        );
    }

    private renderReportCard(
        snapshot: ReportCardSnapshot,
        expanded: boolean,
    ) {
        const buttons: BugCardButton[] = [];
        if (snapshot.collapsible) {
            buttons.push({
                text: expanded ? '🔼 收起详细报告' : '📖 展开详细报告',
                type: 'default',
                value: {
                    kind: REPORT_TOGGLE_ACTION_KIND,
                    reportId: snapshot.reportId,
                    bugId: snapshot.bugId,
                    expanded: !expanded,
                },
            });
        }
        if (snapshot.showContinueButton) {
            buttons.push({
                text: '▶️ 继续分析',
                type: 'primary',
                value: {
                    kind: CONTINUE_ANALYSIS_ACTION_KIND,
                    bugId: snapshot.bugId,
                    reportId: snapshot.reportId,
                    expanded,
                },
            });
        }

        const bugUrl = this.resolveBugUrl(snapshot.bugId);
        return buildBugCard(() => this.config.notification.createCard(), {
            bugId: snapshot.bugId,
            color: snapshot.color,
            bugTitle: snapshot.bugTitle,
            ...(bugUrl !== undefined && { bugUrl }),
            fields: snapshot.fields,
            bugLogDir: snapshot.bugLogDir,
            maxMarkdownLength: this.maxCardMarkdownLength,
            markdown: snapshot.collapsible && !expanded
                ? snapshot.briefMarkdown
                : formatMarkdownForFeishuCard(snapshot.fullMarkdown) || snapshot.fullMarkdown.replace(/`+/g, ''),
            ...(snapshot.footerNote !== undefined && { footerNote: snapshot.footerNote }),
            ...(buttons.length > 0 && { buttons }),
        });
    }

    private saveReportSnapshot(snapshot: ReportCardSnapshot): void {
        if (this.reportSnapshots.has(snapshot.reportId)) {
            this.reportSnapshots.delete(snapshot.reportId);
        }
        this.reportSnapshots.set(snapshot.reportId, snapshot);
        while (this.reportSnapshots.size > MAX_CACHED_REPORTS) {
            const oldestKey = this.reportSnapshots.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            this.reportSnapshots.delete(oldestKey);
        }
    }

    private async rebuildFallbackSnapshot(
        rawBugId: number,
        reportId?: string,
    ): Promise<ReportCardSnapshot | undefined> {
        if (!Number.isInteger(rawBugId) || rawBugId <= 0) {
            return undefined;
        }
        const bugId = toBugId(rawBugId, 'bugId');
        const session = this.config.store.getSession(bugId);
        if (!session) {
            return undefined;
        }

        const rawSummary = session.summary?.trim() ?? '';
        let fullText =
            rawSummary.length > 0 ? normalizeRcaReportMarkdown(rawSummary) || rawSummary : '';
        if (session.bugLogDir) {
            try {
                const diskReport = await readFile(
                    path.join(session.bugLogDir, 'report.md'),
                    'utf8',
                );
                if (diskReport.trim().length > 0) {
                    fullText = stripReportFileHeader(diskReport) || diskReport.trim();
                }
            } catch {
                // Fall back to stored session summary when report.md is unavailable.
            }
        }
        if (!fullText) {
            return undefined;
        }

        const brief = buildBriefReportSummary(fullText);
        const snapshot: ReportCardSnapshot = {
            reportId: reportId ?? randomUUID(),
            bugId: session.bugId,
            bugTitle: session.title,
            color: session.status === 'failed' ? 'red' : 'green',
            fields: [{ label: '会话状态', value: session.status }],
            bugLogDir: session.bugLogDir,
            fullMarkdown: fullText,
            briefMarkdown: brief.summary,
            collapsible: brief.collapsible,
            footerNote: `可继续发送 /${session.bugId} <问题> 追问`,
            showContinueButton: false,
        };
        this.saveReportSnapshot(snapshot);
        return snapshot;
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
        const fields: Array<{ label: string; value: string; isShort?: boolean }> = [
            { label: '会话状态', value: session.status },
        ];
        if (session.zentaoStatus !== undefined) {
            fields.push({ label: '禅道状态', value: session.zentaoStatus });
        }
        if (session.closedAt !== undefined) {
            fields.push({ label: '关闭时间', value: session.closedAt });
        }

        const parts = [note];
        if (session.summary && session.summary.trim().length > 0) {
            const formattedSummary =
                formatMarkdownForFeishuCard(normalizeRcaReportMarkdown(session.summary) || session.summary) ||
                session.summary.replace(/`+/g, '');
            parts.push('', '**历史摘要：**', formattedSummary);
        }

        await this.replyWithBugCard(messageId, {
            bugId: session.bugId,
            color: 'grey',
            bugTitle: session.title,
            fields,
            bugLogDir: session.bugLogDir,
            markdown: parts.join('\n'),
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
