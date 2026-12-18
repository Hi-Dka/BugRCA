import { type SessionUpdate } from '../../agent';
import { type CardBuilder } from '../../notification';
import { type BugId } from '../../zentao';
import {
    extractFinalResponseFromPromptResult,
    formatMarkdownForFeishuCardV2,
    normalizeRcaReportMarkdown,
} from '../reportFormat';
import { type BugSessionRecord, type PromptSessionResult } from '../types/SessionTypes';
import {
    type BugCardButton,
    type BugCardHeaderTag,
    type BugCardOptions,
    buildBugCard,
    buildCardReportPresentation,
    buildZenTaoBugUrl,
} from './cardFormatter';

export const REPORT_TOGGLE_ACTION_KIND = 'bugrca_report_toggle';
export const CONTINUE_ANALYSIS_ACTION_KIND = 'bugrca_continue';

export interface FeishuBugCardBuilderConfig {
    createCard: () => CardBuilder;
    zentaoBaseUrl?: string | undefined;
    formatBugUrl?: ((bugId: BugId | number) => string) | undefined;
    maxCardMarkdownLength: number;
}

/**
 * Assembles Bug-lifecycle Feishu Card JSON 2.0 payloads (analysis completion, follow-up Q&A,
 * reused/closed session views, and proactive poller notifications).
 */
export class FeishuBugCardBuilder {
    constructor(private readonly config: FeishuBugCardBuilderConfig) {}

    resolveBugUrl(bugId: BugId | number): string | undefined {
        if (this.config.formatBugUrl) {
            return this.config.formatBugUrl(bugId);
        }
        return buildZenTaoBugUrl(this.config.zentaoBaseUrl, bugId);
    }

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

    buildPromptCard(turn: PromptSessionResult): CardBuilder {
        const bugId = turn.session.bugId;
        const stopReason = turn.promptResult.stopReason;
        const isInterrupted = stopReason !== 'end_turn';
        const isResumeAnalysis = turn.mode === 'resume_analysis';
        const rawText = turn.promptResult.text.trim();
        const normalizedText =
            rawText.length > 0 ? extractFinalResponseFromPromptResult(turn.promptResult) : '';
        const fullMarkdown =
            normalizedText.length > 0
                ? normalizedText
                : isInterrupted
                  ? isResumeAnalysis
                      ? '本轮分析在输出正文前被中断。'
                      : '本轮回答在输出正文前被中断。'
                  : 'Agent 本轮未返回文本内容。';

        const presentation = buildCardReportPresentation(fullMarkdown);
        const headerTags: BugCardHeaderTag[] = [];
        if (isInterrupted) {
            headerTags.push({ text: '已中断', color: 'orange' });
        } else if (turn.session.status === 'force') {
            headerTags.push({ text: '已锁定', color: 'orange' });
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
                footerNote: isResumeAnalysis
                    ? `分析未完成，上下文已保留，可点击「继续分析」或发送 @机器人 ${bugId} close 重开`
                    : '回答未完成，上下文已保留，可点击「继续回答」或继续发送追问',
            }),
        });
    }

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

        return this.createBugCard({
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

    buildAlreadyAnalyzedCardOptions(session: BugSessionRecord): BugCardOptions {
        const rawSummary = session.summary?.trim() ?? '';
        const summary =
            (rawSummary.length > 0 ? normalizeRcaReportMarkdown(rawSummary) || rawSummary : '') ||
            '暂无分析摘要。';
        const fullMarkdown = `Bug #${session.bugId} 已完成分析，无需重复分析。\n\n${summary}`;
        const presentation = buildCardReportPresentation(fullMarkdown);
        const headerTags: BugCardHeaderTag[] =
            session.status === 'force' ? [{ text: '已锁定', color: 'orange' }] : [];

        return {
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
            footerNote: `发送 @机器人 ${session.bugId} 你的问题 可继续追问`,
        };
    }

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

        return {
            bugId: session.bugId,
            color: 'grey',
            bugTitle: session.title,
            headerTags,
            bugLogDir: session.bugLogDir,
            markdown: note,
            ...(collapsiblePanel !== undefined && { collapsiblePanel }),
        };
    }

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
            color: 'blue',
            bugTitle: session.title,
            markdown: `Bug #${session.bugId} 当前状态为 ${session.status}，请稍候。`,
        };
    }

    buildPollerOpenErrorCard(info: {
        bugId: BugId;
        title: string;
        errorMessage: string;
    }): CardBuilder {
        return this.createBugCard({
            bugId: info.bugId,
            color: 'red',
            bugTitle: info.title,
            headerTags: [{ text: '失败', color: 'red' }],
            markdown: `后台自动分析失败：${info.errorMessage}`,
            footerNote: `可发送 @机器人 ${info.bugId} analysis 重试，或 @机器人 ${info.bugId} force 强制分析`,
        });
    }

    buildPollerClosedCard(info: {
        session: BugSessionRecord;
        zentaoStatus: string;
        assignedTo?: string | undefined;
    }): CardBuilder {
        const assigneeText = info.assignedTo ? `，当前指派给 ${info.assignedTo}` : '';
        return this.createBugCard({
            bugId: info.session.bugId,
            color: 'grey',
            bugTitle: info.session.title,
            headerTags: [{ text: '已关闭', color: 'neutral' }],
            markdown: `后台同步检测到禅道状态已变更为 ${info.zentaoStatus}${assigneeText}，已自动关闭分析会话并清理工作区。`,
            footerNote: `如需重新分析，可发送 @机器人 ${info.session.bugId} force`,
        });
    }
}
