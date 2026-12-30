import { type SessionUpdate } from '../../agent';
import { formatMarkdownForFeishuCardV2, type CardBuilder } from '@bugrca/shared';
import { type BugId } from '../../zentao';
import { type ReportFileChange } from '../../session';
import {
    extractFinalResponseFromPromptResult,
    stripDetailSeparator,
} from '../../session';
import { type BugSessionRecord, type PromptSessionResult } from '../../session';
import { buildBugCard, buildCardReportPresentation, buildZenTaoBugUrl } from './bugCard';
import { type BugCardButton, type BugCardHeaderTag, type BugCardOptions } from './types';

export const REPORT_TOGGLE_ACTION_KIND = 'bugrca_report_toggle';
export const CONTINUE_ANALYSIS_ACTION_KIND = 'bugrca_continue';

/**
 * Configuration options for {@link FeishuBugCardBuilder}, providing the card factory, bug URL resolution, and report truncation settings.
 */
export interface FeishuBugCardBuilderConfig {
    createCard: () => CardBuilder;
    zentaoBaseUrl?: string | undefined;
    formatBugUrl?: ((bugId: BugId | number) => string) | undefined;
    maxCardMarkdownLength: number;
    detailSeparator?: string | undefined;
}

/**
 * Assembles Bug-lifecycle Feishu Card JSON 2.0 payloads (analysis completion, follow-up Q&A,
 * reused/closed session views, and proactive poller notifications).
 */
export class FeishuBugCardBuilder {
    /**
     * Creates a `FeishuBugCardBuilder` with the supplied card factory and formatting configuration.
     *
     * @param config - Builder configuration including card factory, URL formatter, Markdown length limit, and optional detail separator.
     */
    constructor(private readonly config: FeishuBugCardBuilderConfig) {}

    /**
     * Resolves the ZenTao web URL for a bug using `formatBugUrl` if configured, falling back to `zentaoBaseUrl`.
     *
     * @param bugId - Numeric bug identifier.
     * @returns The resolved ZenTao URL, or `undefined` when neither `formatBugUrl` nor `zentaoBaseUrl` is configured.
     */
    resolveBugUrl(bugId: BugId | number): string | undefined {
        if (this.config.formatBugUrl) {
            return this.config.formatBugUrl(bugId);
        }
        return buildZenTaoBugUrl(this.config.zentaoBaseUrl, bugId);
    }

    /**
     * Creates a Feishu bug card with default bug URL and Markdown length limit applied from the builder configuration.
     *
     * @param options - Bug card layout, content, and metadata options.
     * @returns The populated {@link CardBuilder} instance.
     */
    createBugCard(options: BugCardOptions): CardBuilder {
        const bugUrl = options.bugUrl ?? this.resolveBugUrl(options.bugId);
        return buildBugCard(this.config.createCard, {
            ...options,
            ...(bugUrl !== undefined && { bugUrl }),
            ...(options.maxMarkdownLength === undefined && {
                maxMarkdownLength: this.config.maxCardMarkdownLength,
            }),
        });
    }

    /**
     * Builds a Feishu card for a completed or interrupted follow-up or resume-analysis prompt turn.
     * Renders authored reports when newly created or updated during resumed analysis, and attaches a continue button and warning tag when the turn was interrupted.
     *
     * @param turn - Result of executing a prompt turn against a bug session.
     * @returns The populated {@link CardBuilder} instance for the turn.
     */
    buildPromptCard(turn: PromptSessionResult): CardBuilder {
        const bugId = turn.session.bugId;
        const stopReason = turn.promptResult.stopReason;
        const isInterrupted = stopReason !== 'end_turn';
        const isResumeAnalysis = turn.mode === 'resume_analysis';
        const authoredReport = turn.reportMarkdown?.trim() ?? '';
        const shouldRenderReportCard =
            (turn.reportChange === 'created' ||
                (isResumeAnalysis && turn.reportChange === 'updated')) &&
            authoredReport.length > 0;
        const rawText = turn.promptResult.text.trim();
        const normalizedText =
            rawText.length > 0 ? extractFinalResponseFromPromptResult(turn.promptResult) : '';
        const fullMarkdown = shouldRenderReportCard
            ? authoredReport
            : normalizedText.length > 0
              ? normalizedText
              : isInterrupted
                ? isResumeAnalysis
                    ? '本轮分析在输出正文前被中断。'
                    : '本轮回答在输出正文前被中断。'
                : 'Agent 本轮未返回文本内容。';

        const presentation = buildCardReportPresentation(
            fullMarkdown,
            this.config.detailSeparator,
        );
        const headerTags: BugCardHeaderTag[] = [];
        if (isInterrupted) {
            headerTags.push({ text: '已中断', color: 'orange' });
        } else {
            if (shouldRenderReportCard) {
                headerTags.push({ text: '分析完成', color: 'green' });
            }
            if (turn.session.status === 'force') {
                headerTags.push({ text: '已锁定', color: 'orange' });
            }
        }

        const continueMode = isResumeAnalysis ? 'resume_analysis' : 'resume_followup';
        const continueLabel = isResumeAnalysis ? '继续分析' : '继续回答';
        const buttons: BugCardButton[] = isInterrupted
            ? [
                  {
                      text: continueLabel,
                      type: 'primary',
                      value: {
                          kind: CONTINUE_ANALYSIS_ACTION_KIND,
                          bugId,
                          mode: continueMode,
                      },
                  },
              ]
            : [];

        return this.createBugCard({
            bugId,
            color: isInterrupted ? 'orange' : shouldRenderReportCard ? 'green' : 'wathet',
            widthMode: 'fill',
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
                footerNote: isResumeAnalysis
                    ? `分析未完成，上下文已保留，可点击「继续分析」或发送 @机器人 ${bugId} close 重开`
                    : '回答未完成，上下文已保留，可点击「继续回答」或继续发送追问',
            }),
            ...(!isInterrupted &&
                shouldRenderReportCard && {
                    footerNote: `发送 @机器人 ${bugId} 你的问题 可继续追问`,
                }),
        });
    }

    /**
     * Builds a Feishu completion card after opening or force-opening a bug session.
     * Prefers newly created report Markdown over prompt output or stored summary, and includes a continue button when the initial turn stopped early.
     *
     * @param outcome - Session open result containing the session record and optional prompt result and report payload.
     * @param mode - Open mode (`'normal'` or `'force'`), affecting header tags and fallback copy.
     * @returns The populated {@link CardBuilder} instance for the open outcome.
     */
    buildOpenCompletionCard(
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
    ): CardBuilder {
        const bugId = outcome.session.bugId;
        const stopReason = outcome.promptResult?.stopReason;
        const isInterrupted = stopReason !== undefined && stopReason !== 'end_turn';
        const authoredReport = outcome.reportMarkdown?.trim() ?? '';
        const hasCreatedReport = outcome.reportChange === 'created' && authoredReport.length > 0;
        const rawText = outcome.promptResult?.text?.trim() ?? '';
        const normalizedPrompt =
            outcome.promptResult && rawText.length > 0
                ? extractFinalResponseFromPromptResult(outcome.promptResult)
                : '';
        const storedSummary = outcome.session.summary?.trim() ?? '';
        const fullMarkdown = hasCreatedReport
            ? authoredReport
            : normalizedPrompt.length > 0
              ? normalizedPrompt
              : storedSummary.length > 0
                ? storedSummary
                : isInterrupted
                  ? '本轮分析在输出正文前被中断。'
                  : mode === 'force'
                    ? '强制分析已完成。'
                    : '初始分析已完成。';

        const presentation = buildCardReportPresentation(
            fullMarkdown,
            this.config.detailSeparator,
        );
        const headerTags: BugCardHeaderTag[] = [];
        if (isInterrupted) {
            headerTags.push({ text: '已中断', color: 'orange' });
        } else {
            if (hasCreatedReport || (outcome.promptResult === undefined && storedSummary.length > 0)) {
                headerTags.push({ text: '分析完成', color: 'green' });
            }
            if (mode === 'force' || outcome.session.status === 'force') {
                headerTags.push({ text: '已锁定', color: 'orange' });
            }
        }

        const footerNote = isInterrupted
            ? `分析未完成，上下文已保留，可点击「继续分析」或发送 @机器人 ${bugId} close 重开`
            : `发送 @机器人 ${bugId} 你的问题 可继续追问`;

        const buttons: BugCardButton[] = isInterrupted
            ? [
                  {
                      text: '继续分析',
                      type: 'primary',
                      value: {
                          kind: CONTINUE_ANALYSIS_ACTION_KIND,
                          bugId,
                          mode: 'resume_analysis',
                      },
                  },
              ]
            : [];

        const cardColor = isInterrupted
            ? 'orange'
            : hasCreatedReport || (outcome.promptResult === undefined && storedSummary.length > 0)
              ? 'green'
              : 'wathet';

        return this.createBugCard({
            bugId,
            color: cardColor,
            widthMode: 'fill',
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

    /**
     * Builds card options for a bug that has already been analyzed, presenting its stored summary with optional collapsible detail.
     *
     * @param session - Existing bug session record whose summary is displayed.
     * @returns {@link BugCardOptions} ready to pass to `createBugCard`.
     */
    buildAlreadyAnalyzedCardOptions(session: BugSessionRecord): BugCardOptions {
        const rawSummary = session.summary?.trim() ?? '';
        const summary = rawSummary || '暂无分析摘要。';
        const fullMarkdown = `Bug #${session.bugId} 已完成分析，无需重复分析。\n\n${summary}`;
        const presentation = buildCardReportPresentation(
            fullMarkdown,
            this.config.detailSeparator,
        );
        const headerTags: BugCardHeaderTag[] = [{ text: '分析完成', color: 'green' }];
        if (session.status === 'force') {
            headerTags.push({ text: '已锁定', color: 'orange' });
        }

        return {
            bugId: session.bugId,
            color: 'green',
            widthMode: 'fill',
            bugTitle: session.title,
            headerTags,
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
            footerNote: `发送 @机器人 ${session.bugId} 你的问题 可继续追问`,
        };
    }

    /**
     * Builds card options for a closed or force-closed bug session, attaching a collapsible historical summary panel when available.
     *
     * @param session - Closed bug session record.
     * @param note - Primary Markdown message explaining the closed state.
     * @returns {@link BugCardOptions} ready to pass to `createBugCard`.
     */
    buildClosedCardOptions(session: BugSessionRecord, note: string): BugCardOptions {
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
            const cleanedSummary = stripDetailSeparator(
                session.summary,
                this.config.detailSeparator,
            );
            const formattedSummary =
                formatMarkdownForFeishuCardV2(cleanedSummary) ||
                cleanedSummary.replace(/`+/g, '');
            if (formattedSummary.trim().length > 0) {
                collapsiblePanel = {
                    title: '查看历史分析摘要',
                    markdown: formattedSummary,
                    expanded: false,
                };
            }
        }

        return {
            bugId: session.bugId,
            color: 'grey',
            widthMode: 'default',
            bugTitle: session.title,
            headerTags,
            bugLogDir: session.bugLogDir,
            markdown: note,
            ...(collapsiblePanel !== undefined && { collapsiblePanel }),
        };
    }

    /**
     * Builds card options representing an existing session that was reused instead of starting a new analysis run.
     * Delegates to `buildAlreadyAnalyzedCardOptions` for active/forced sessions and `buildClosedCardOptions` for closed sessions.
     *
     * @param session - Reused bug session record.
     * @returns {@link BugCardOptions} matching the session's current lifecycle status.
     */
    buildReusedSessionCardOptions(session: BugSessionRecord): BugCardOptions {
        if (session.status === 'active' || session.status === 'force') {
            return this.buildAlreadyAnalyzedCardOptions(session);
        }
        if (session.status === 'closed' || session.status === 'force_closed') {
            return this.buildClosedCardOptions(
                session,
                `Bug #${session.bugId} 已处于 ${session.status} 状态。`,
            );
        }
        return {
            bugId: session.bugId,
            color: 'wathet',
            widthMode: 'default',
            bugTitle: session.title,
            markdown: `Bug #${session.bugId} 当前状态为 ${session.status}，请稍候。`,
        };
    }

    /**
     * Builds a proactive error card notifying Feishu that background poller analysis failed for a bug.
     *
     * @param info - Failure details including `bugId`, `title`, and `errorMessage`.
     * @returns The populated error {@link CardBuilder} instance.
     */
    buildPollerOpenErrorCard(info: {
        bugId: BugId;
        title: string;
        errorMessage: string;
    }): CardBuilder {
        return this.createBugCard({
            bugId: info.bugId,
            color: 'red',
            widthMode: 'default',
            icon: 'warning_outlined',
            iconColor: 'red',
            bugTitle: info.title,
            headerTags: [{ text: '失败', color: 'red' }],
            markdown: `后台自动分析失败：${info.errorMessage}`,
            footerNote: `可发送 @机器人 ${info.bugId} analysis 重试，或 @机器人 ${info.bugId} force 强制分析`,
        });
    }

    /**
     * Builds a proactive notification card informing Feishu that the background poller auto-closed a session after a ZenTao status change.
     *
     * @param info - Closure details including the closed `session`, updated `zentaoStatus`, and optional `assignedTo`.
     * @returns The populated closure {@link CardBuilder} instance.
     */
    buildPollerClosedCard(info: {
        session: BugSessionRecord;
        zentaoStatus: string;
        assignedTo?: string | undefined;
    }): CardBuilder {
        const assigneeText = info.assignedTo ? `，当前指派给 ${info.assignedTo}` : '';
        return this.createBugCard({
            bugId: info.session.bugId,
            color: 'grey',
            widthMode: 'default',
            bugTitle: info.session.title,
            headerTags: [{ text: '已关闭', color: 'neutral' }],
            markdown: `后台同步检测到禅道状态已变更为 ${info.zentaoStatus}${assigneeText}，已自动关闭分析会话并清理工作区。`,
            footerNote: `如需重新分析，可发送 @机器人 ${info.session.bugId} force`,
        });
    }
}
