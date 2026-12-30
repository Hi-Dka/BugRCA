import path from 'node:path';
import { type FallbackPromptContext, type InitialPromptContext } from '../types/SessionTypes';
import { renderPromptTemplate } from './render';
import {
    DEFAULT_DETAIL_SEPARATOR,
    type PromptTemplateSet,
    type ResumePromptContext,
    type ResumePromptMode,
} from './types';

/**
 * Formats downloaded attachment file paths as a Markdown bullet list for prompt injection.
 *
 * @param downloadedFiles - List of local file paths downloaded for the bug.
 * @returns A newline-delimited bullet list, or `'(no attachments)'` when `downloadedFiles` is empty.
 */
function formatAttachmentsList(downloadedFiles: readonly string[]): string {
    return downloadedFiles.length > 0
        ? downloadedFiles.map((filePath) => `- ${filePath}`).join('\n')
        : '(no attachments)';
}

/**
 * Formats extracted logcat temporary directories and their timestamp/file-count metadata as a Markdown bullet list.
 *
 * @param ctx - Initial prompt context containing optional materialized `bugLog` archive metadata.
 * @returns A newline-delimited bullet list of logcat directories, or an empty string if none exist.
 */
function formatLogcatDirs(ctx: InitialPromptContext): string {
    const lines: string[] = [];
    if (ctx.bugLog) {
        for (const archive of ctx.bugLog.extractedArchives) {
            for (const lc of archive.logcatDirs) {
                const span =
                    lc.timestamps.wallClockStart && lc.timestamps.wallClockEnd
                        ? ` (${lc.timestamps.wallClockStart} ~ ${lc.timestamps.wallClockEnd}, ${lc.fileCount} files)`
                        : ` (${lc.fileCount} files)`;
                lines.push(`- ${lc.tmpDir}${span}`);
            }
        }
    }
    return lines.join('\n');
}

/**
 * Formats prior analysis metadata and incremental ZenTao actions for a reopened or reassigned bug.
 * Strips HTML tags and truncates action comments to 160 characters; returns an empty string when no `priorContext` is present.
 *
 * @param ctx - Initial prompt context containing optional `bugLog.priorContext`.
 * @returns A formatted multi-line prior-context block, or an empty string when unavailable.
 */
function formatPriorContext(ctx: InitialPromptContext): string {
    const prior = ctx.bugLog?.priorContext;
    if (!prior) {
        return '';
    }

    const lines: string[] = [
        'Prior analysis context (reopened / reassigned bug):',
        `- Previous BugLog directory: ${prior.previousDir}`,
    ];
    if (prior.priorReportPath) {
        lines.push(`- Previous report file: ${prior.priorReportPath}`);
    }
    const deltaHeader =
        prior.priorMaxActionId !== undefined
            ? `New actions since prior analysis (action.id > ${prior.priorMaxActionId}):`
            : 'New actions since prior analysis:';
    lines.push(deltaHeader);
    if (prior.newActions.length === 0) {
        lines.push('- (none)');
    } else {
        for (const action of prior.newActions) {
            const extraSuffix = action.extra?.trim() ? ` (${action.extra.trim()})` : '';
            const commentPreview = action.comment
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 160);
            lines.push(
                `- #${action.id} [${action.date}] ${action.actor} - ${action.action}${extraSuffix}${commentPreview ? `: ${commentPreview}` : ''}`,
            );
        }
    }
    return lines.join('\n');
}

/**
 * Builds the flat placeholder variable map used when rendering initial analysis prompt templates.
 * Derives standard `bug.md`, `bug.json`, and `report.md` paths under `ctx.bugLogDir` and formats attachments, logcat directories, and prior context.
 *
 * @param ctx - Initial prompt context for the bug session.
 * @param templates - Optional template overrides providing `reportTemplate` and `detailSeparator`.
 * @returns A string-keyed map of template placeholder values.
 */
export function buildInitialPromptVariables(
    ctx: InitialPromptContext,
    templates?: Pick<PromptTemplateSet, 'reportTemplate' | 'detailSeparator'>,
): Record<string, string> {
    return {
        bugId: String(ctx.bugId),
        bugTitle: ctx.detail.bug.title,
        bugStatus: ctx.detail.bug.status,
        worktreePath: ctx.worktreePath,
        bugLogDir: ctx.bugLogDir,
        bugMdPath: path.join(ctx.bugLogDir, 'bug.md'),
        bugJsonPath: path.join(ctx.bugLogDir, 'bug.json'),
        reportMdPath: path.join(ctx.bugLogDir, 'report.md'),
        attachmentsList: formatAttachmentsList(ctx.downloadedFiles),
        logcatDirs: formatLogcatDirs(ctx),
        priorContext: formatPriorContext(ctx),
        reportTemplate: templates?.reportTemplate ?? '',
        detailSeparator: templates?.detailSeparator ?? DEFAULT_DETAIL_SEPARATOR,
    };
}

/**
 * Renders the user-configured initial analysis prompt template with bug context and `{{reportTemplate}}`.
 */
export function buildInitialPromptFromTemplate(
    templates: Pick<PromptTemplateSet, 'initial' | 'reportTemplate' | 'detailSeparator'>,
    ctx: InitialPromptContext,
): string {
    return renderPromptTemplate(templates.initial, buildInitialPromptVariables(ctx, templates)).trim();
}

/**
 * Renders the fallback follow-up prompt used when ACP `loadSession` is unavailable.
 */
export function buildFallbackPromptFromTemplate(
    templates: Pick<PromptTemplateSet, 'followup' | 'detailSeparator'>,
    ctx: FallbackPromptContext,
): string {
    if (!templates.followup) {
        return defaultFallbackPrompt(ctx);
    }
    const bugLogDir = ctx.session.bugLogDir ?? '';
    return renderPromptTemplate(templates.followup, {
        bugId: String(ctx.session.bugId),
        bugTitle: ctx.session.title,
        bugLogDir,
        reportMdPath: bugLogDir ? path.join(bugLogDir, 'report.md') : '',
        previousSummary: ctx.session.summary ?? '',
        userPrompt: ctx.userPrompt,
        detailSeparator: templates.detailSeparator ?? DEFAULT_DETAIL_SEPARATOR,
    }).trim();
}

/**
 * Renders the resume prompt dispatched when a user clicks Continue on an interrupted card.
 */
export function buildResumePromptFromTemplate(
    templates: Partial<PromptTemplateSet> | undefined,
    mode: ResumePromptMode,
    ctx: ResumePromptContext,
): string {
    const rawTemplate =
        mode === 'resume_followup' ? templates?.resumeFollowup : templates?.resumeAnalysis;
    if (rawTemplate && rawTemplate.trim().length > 0) {
        const bugLogDir = ctx.bugLogDir ?? '';
        return renderPromptTemplate(rawTemplate, {
            bugId: String(ctx.bugId),
            bugTitle: ctx.title,
            bugLogDir,
            reportMdPath: bugLogDir ? path.join(bugLogDir, 'report.md') : '',
            reportTemplate: templates?.reportTemplate ?? '',
            detailSeparator: templates?.detailSeparator ?? DEFAULT_DETAIL_SEPARATOR,
        }).trim();
    }

    return mode === 'resume_followup'
        ? `Continue answering the interrupted follow-up question for Bug #${ctx.bugId}.`
        : `Continue completing the interrupted analysis for Bug #${ctx.bugId}.`;
}

/**
 * Minimal factual context prompt used only when programmatic callers construct
 * `SessionManager` without `promptTemplates` or `buildInitialPrompt`.
 */
export function defaultInitialPrompt(ctx: InitialPromptContext): string {
    const vars = buildInitialPromptVariables(ctx);
    const sections: string[] = [
        `Bug #${vars['bugId']}: ${vars['bugTitle']}`,
        `Status: ${vars['bugStatus']}`,
        `Working directory: ${vars['worktreePath']}`,
        `BugLog directory: ${vars['bugLogDir']}`,
        `Summary markdown: ${vars['bugMdPath']}`,
        `Raw JSON detail: ${vars['bugJsonPath']}`,
        `Report output file: ${vars['reportMdPath']}`,
        'Downloaded attachments:',
        vars['attachmentsList']!,
    ];

    if (vars['logcatDirs']) {
        sections.push('Consolidated logcat tmp directories:', vars['logcatDirs']);
    }
    if (vars['priorContext']) {
        sections.push('', vars['priorContext']);
    }
    return sections.join('\n');
}

/**
 * Minimal factual fallback prompt used when `loadSession` is unavailable and no
 * custom `agent.prompts.followup` template is configured.
 */
export function defaultFallbackPrompt(ctx: FallbackPromptContext): string {
    const parts: string[] = [
        `Bug #${ctx.session.bugId}: ${ctx.session.title}`,
    ];
    if (ctx.session.bugLogDir) {
        parts.push(`BugLog directory: ${ctx.session.bugLogDir}`);
    }
    if (ctx.session.summary) {
        parts.push(`Previous analysis summary:\n${ctx.session.summary}`);
    }
    parts.push(`User follow-up:\n${ctx.userPrompt}`);
    return parts.join('\n\n');
}
