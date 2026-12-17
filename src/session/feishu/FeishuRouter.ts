import { type MessageEvent } from '../../notification';
import { logger } from '../../utils/logger';
import { type BugId } from '../../zentao';
import { SessionError } from '../errors/SessionError';
import {
    type ActiveOpenSessionResult,
    type BugSessionRecord,
    type OpenSessionResult,
    type PromptSessionResult,
} from '../types/SessionTypes';
import {
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    buildBugCard,
    buildFormatErrorCard,
    buildZenTaoBugUrl,
} from './cardFormatter';
import { parseFeishuCommand } from './commandParser';
import { type FeishuRouterConfig } from './types';

const log = logger.tag('FeishuRouter');

/**
 * Routes personal-assistant Feishu `p2p` `/<bugId>` commands and conversations to
 * {@link SessionManager} and replies with standardized `Bug #<bugId>` Markdown cards.
 */
export class FeishuRouter {
    private readonly maxCardMarkdownLength: number;
    private unsubscribe: (() => void) | undefined;
    private readonly backgroundTasks = new Set<Promise<void>>();
    private readonly pendingOpenBugs = new Set<number>();

    constructor(private readonly config: FeishuRouterConfig) {
        this.maxCardMarkdownLength =
            config.maxCardMarkdownLength ?? DEFAULT_MAX_CARD_MARKDOWN_LENGTH;
    }

    /**
     * Subscribes to inbound Feishu messages on the configured notification adapter.
     */
    start(): void {
        if (this.unsubscribe) {
            return;
        }
        this.unsubscribe = this.config.notification.onMessage(async (event) => {
            await this.handleMessage(event);
        });
    }

    /**
     * Unsubscribes from inbound Feishu messages.
     */
    stop(): void {
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = undefined;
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
                '该 Bug 会话已关闭，默认不重新开启分析。如需强行重新分析，请发送 `/' +
                    `${bugId} force\`。`,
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
                    markdown: `分析失败：${message}\n\n可发送 \`/${bugId} analysis\` 重试，或发送 \`/${bugId} force\` 强制重新分析。`,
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
                    markdown: `该 Bug 在禅道中已处于 \`${detail.status}\` 状态，无需进入分析步骤（未写入本地会话数据库）。如需强制分析，可发送 \`/${bugId} force\`。`,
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
                markdown: `Bug #${bugId} 当前正在初始分析中，禁止执行 \`force\` 强制开启。请等待分析完成，或发送 \`/${bugId} close\` 强行中断。`,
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
                markdown: `Bug #${bugId} 当前已处于 \`force\` 锁定状态，可直接发送 \`/${bugId} <问题>\` 对话；如需关闭请发送 \`/${bugId} close\`。`,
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
                    markdown: `已将 Bug #${bugId} 原地锁定为 \`force\` 状态（保留现有工作区与 Agent 上下文）。后续不会因禅道状态变化自动关闭，需显式发送 \`/${bugId} close\` 才会关闭。`,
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
                markdown: `已收到强制分析指令（\`force\`），正在绕过终态拦截并拉起分析，请稍候...`,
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
                    markdown: `已将 Bug #${bugId} 锁定为 \`force\` 状态。`,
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
                    `Bug #${bugId} 已处于 \`force_closed\` 状态，后台 Poller 不会自动拉起。如需重开请发送 \`/${bugId} force\`。`,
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
            ? `已强行打断运行中的任务并强制关闭 Bug #${bugId} 会话（状态已置为 \`force_closed\`），关联工作区与分支已清理，后台 Poller 将不再自动拉起。`
            : `已强制关闭 Bug #${bugId} 会话（状态已置为 \`force_closed\`），关联工作区与分支已清理，后台 Poller 将不再自动拉起。`;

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
                markdown: `Bug #${bugId} 尚未开始分析，请先发送 \`/${bugId} analysis\`（或 \`/${bugId} force\`）。`,
            });
            return;
        }

        if (session.status === 'closed' || session.status === 'force_closed') {
            await this.replyClosedCard(
                event.messageId,
                session,
                `Bug #${bugId} 会话已关闭（当前状态：\`${session.status}\`），无法继续对话。如需重新分析请发送 \`/${bugId} force\`。`,
            );
            return;
        }

        if (session.status === 'failed') {
            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: 'orange',
                bugTitle: session.title,
                fields: [{ label: '会话状态', value: 'failed' }],
                markdown: `Bug #${bugId} 上次分析失败${session.errorMessage ? `（${session.errorMessage}）` : ''}，请先发送 \`/${bugId} analysis\` 重试或 \`/${bugId} force\` 强制重新分析。`,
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

            const stopReason = turn.promptResult.stopReason;
            const isInterrupted = stopReason !== 'end_turn';
            const rawText = turn.promptResult.text.trim();
            const replyBody =
                rawText.length > 0
                    ? turn.promptResult.text
                    : isInterrupted
                      ? '（Agent 本轮中断前未输出正文）'
                      : '（Agent 本轮未返回文本内容）';

            const markdown = isInterrupted
                ? [
                      replyBody,
                      '',
                      `> ⚠️ 本轮对话未正常完成（\`stopReason=${stopReason}\`），可能是某条命令触发了只读权限限制。当前会话已保留，可直接发送 \`/${bugId} 请换用只读命令继续刚才的分析\` 接着执行。`,
                  ].join('\n')
                : replyBody;

            await this.replyWithBugCard(event.messageId, {
                bugId,
                color: isInterrupted ? 'orange' : 'blue',
                bugTitle: turn.session.title,
                fields: [{ label: '会话状态', value: turn.session.status }],
                bugLogDir: turn.session.bugLogDir,
                markdown,
            });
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
        const bugId = outcome.session.bugId;
        const stopReason = outcome.promptResult?.stopReason;
        const isInterrupted = stopReason !== undefined && stopReason !== 'end_turn';
        const rawText = outcome.promptResult?.text?.trim() ?? '';
        const summaryText =
            rawText.length > 0
                ? outcome.promptResult!.text
                : outcome.session.summary?.trim()
                  ? outcome.session.summary
                  : isInterrupted
                    ? '（Agent 本轮中断前未输出正文）'
                    : mode === 'force'
                      ? '强制分析已完成。'
                      : '初始分析已完成。';

        const footerNote = isInterrupted
            ? `> ⚠️ 本轮分析被中断（\`stopReason=${stopReason}\`），以上仅为中断前已生成的部分输出。现有工作区与上下文已保留，可直接发送 \`/${bugId} 请继续完成分析\` 接着往下查，或发送 \`/${bugId} close\` 后重跑。`
            : mode === 'force'
              ? `> 会话已锁定为 \`force\` 状态：可直接发送 \`/${bugId} <问题>\` 对话，需显式发送 \`/${bugId} close\` 才会关闭。`
              : `> 后续可发送 \`/${bugId} <你的问题>\` 继续与 Agent 对话，或发送 \`/${bugId} force\` 锁定会话防止后台自动关闭。`;

        const fields = [
            { label: '会话状态', value: outcome.session.status },
            ...(mode === 'normal' && outcome.session.zentaoStatus !== undefined
                ? [{ label: '禅道状态', value: outcome.session.zentaoStatus }]
                : []),
        ];

        await this.replyWithBugCard(messageId, {
            bugId,
            color: isInterrupted ? 'orange' : 'green',
            bugTitle: outcome.session.title,
            fields,
            bugLogDir: outcome.session.bugLogDir,
            markdown: [summaryText, '', footerNote].join('\n'),
        });
    }

    private async replyAlreadyAnalyzedCard(
        messageId: string,
        session: BugSessionRecord,
    ): Promise<void> {
        const fields = [{ label: '会话状态', value: session.status }];
        const summary = session.summary?.trim() || '（暂无分析摘要）';
        await this.replyWithBugCard(messageId, {
            bugId: session.bugId,
            color: 'green',
            bugTitle: session.title,
            fields,
            bugLogDir: session.bugLogDir,
            markdown: [
                `Bug #${session.bugId} 已完成分析，无需重复分析。`,
                '',
                summary,
                '',
                `> 如需继续追问，请直接发送 \`/${session.bugId} <你的问题>\`。`,
            ].join('\n'),
        });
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
            parts.push('', '**历史摘要：**', session.summary);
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
                `Bug #${session.bugId} 已处于 \`${session.status}\` 状态。`,
            );
            return;
        }
        await this.replyWithBugCard(messageId, {
            bugId: session.bugId,
            color: 'blue',
            bugTitle: session.title,
            markdown: `Bug #${session.bugId} 当前状态为 \`${session.status}\`，请稍候。`,
        });
    }

    private async replyWithBugCard(
        messageId: string,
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
        await this.config.notification.replyCard(messageId, card);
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
