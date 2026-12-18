import path from 'node:path';
import { type FallbackPromptContext, type InitialPromptContext } from './types/SessionTypes';

/**
 * Single source of truth for BugRCA output formatting and structural constraints.
 * Keep `prompts/bug-rca-instructions.md` and `prompts/skills/bug-rca/SKILL.md` aligned
 * with this contract (enforced by cross-file tests in `tests/session-manager.test.ts`).
 */
export const RCA_OUTPUT_CONTRACT = {
    cardFormat: 'Card JSON 2.0',
    summaryHeading: '## 结论摘要',
    detailHeadings: [
        '## 关键证据',
        '### 日志证据',
        '### 源码定位',
        '## 排查链路还原',
        '## 修复建议',
        '## 待确认项',
    ] as const,
    summaryMaxChars: 140,
    followupMaxChars: 60,
    followupSentences: [1, 2] as const,
    detailBullets: [2, 4] as const,
    fencedSnippetLines: [2, 8] as const,
} as const;

const DETAIL_SECTIONS_SUMMARY =
    `"${RCA_OUTPUT_CONTRACT.detailHeadings[0]}" with "${RCA_OUTPUT_CONTRACT.detailHeadings[1]}" & "${RCA_OUTPUT_CONTRACT.detailHeadings[2]}", ` +
    `"${RCA_OUTPUT_CONTRACT.detailHeadings[3]}", "${RCA_OUTPUT_CONTRACT.detailHeadings[4]}", and optional "${RCA_OUTPUT_CONTRACT.detailHeadings[5]}"`;

const BULLET_RANGE = `${RCA_OUTPUT_CONTRACT.detailBullets[0]}-${RCA_OUTPUT_CONTRACT.detailBullets[1]}`;
const SNIPPET_RANGE = `${RCA_OUTPUT_CONTRACT.fencedSnippetLines[0]}-${RCA_OUTPUT_CONTRACT.fencedSnippetLines[1]}`;
const FOLLOWUP_SENTENCE_RANGE = `${RCA_OUTPUT_CONTRACT.followupSentences[0]}-${RCA_OUTPUT_CONTRACT.followupSentences[1]}`;

export const RCA_INITIAL_OUTPUT_INSTRUCTIONS =
    `5. Output ALL text in ultra-simple, concise Simplified Chinese ONLY (replies render in Feishu ${RCA_OUTPUT_CONTRACT.cardFormat} native markdown). ` +
    'Do NOT emit English/Chinese step narration during tool calls, and NEVER emit Markdown pipe tables or horizontal rules (---). ' +
    `Start directly with "${RCA_OUTPUT_CONTRACT.summaryHeading}" in 1-2 direct, concise plain sentences (<= ${RCA_OUTPUT_CONTRACT.summaryMaxChars} chars) stating symptom + direct root cause + impact directly (e.g. "DAB 解调芯片 si46922 上电后始终不响应 CTS，HAL 打开超时并主动 abort，最终导致搜台与播放失败。"). NEVER add labels like "摘要："/"结论："/"现象：", and NEVER emit bullet lists, subheadings, file paths, line numbers, or inline code inside "${RCA_OUTPUT_CONTRACT.summaryHeading}". ` +
    `In expanded detail sections (${DETAIL_SECTIONS_SUMMARY}, ${BULLET_RANGE} concise bullets each) and follow-up Q&A, ` +
    `you MAY sparingly use inline code (\`file.cpp:123\`, \`func()\`) for key symbols/locations, and use brief fenced snippets (\`\`\`cpp / \`\`\`log, ${SNIPPET_RANGE} lines) only when essential or explicitly requested. ` +
    `Keep ordinary follow-up Q&A strictly to ${FOLLOWUP_SENTENCE_RANGE} short sentences (<= ${RCA_OUTPUT_CONTRACT.followupMaxChars} chars) unless the user asks for details.`;

export const RCA_FOLLOWUP_OUTPUT_INSTRUCTIONS =
    `Output requirements (rendering in Feishu ${RCA_OUTPUT_CONTRACT.cardFormat} native markdown): ` +
    `Reply directly in concise Simplified Chinese ONLY (${FOLLOWUP_SENTENCE_RANGE} short sentences, ideally <= ${RCA_OUTPUT_CONTRACT.followupMaxChars} chars; straight to the point without repeating prior analysis or listing unrequested details unless explicitly asked). ` +
    `You may sparingly use inline code (\`file.cpp:123\`, \`func()\`) for key symbols/locations, and use brief fenced code/log snippets (${SNIPPET_RANGE} lines) only when explicitly requested. ` +
    'Do NOT emit tool step narration, Markdown pipe tables, or horizontal rules (---).';

/**
 * Builds the default initial analysis prompt for a newly opened ZenTao bug RCA session.
 */
export function defaultInitialPrompt(ctx: InitialPromptContext): string {
    const fileLines =
        ctx.downloadedFiles.length > 0
            ? ctx.downloadedFiles.map((filePath) => `- ${filePath}`).join('\n')
            : '(no attachments)';
    const logcatLines: string[] = [];
    if (ctx.bugLog) {
        for (const archive of ctx.bugLog.extractedArchives) {
            for (const lc of archive.logcatDirs) {
                const span =
                    lc.timestamps.wallClockStart && lc.timestamps.wallClockEnd
                        ? ` (${lc.timestamps.wallClockStart} ~ ${lc.timestamps.wallClockEnd}, ${lc.fileCount} files)`
                        : ` (${lc.fileCount} files)`;
                logcatLines.push(`- ${lc.tmpDir}${span}`);
            }
        }
    }

    const sections: string[] = [
        `Analyze ZenTao Bug #${ctx.bugId}: ${ctx.detail.bug.title}`,
        `Status: ${ctx.detail.bug.status}`,
        `Working directory: ${ctx.worktreePath}`,
        `BugLog directory: ${ctx.bugLogDir}`,
        `Summary markdown (READ THIS FIRST): ${path.join(ctx.bugLogDir, 'bug.md')}`,
        `Raw JSON detail: ${path.join(ctx.bugLogDir, 'bug.json')}`,
        'Downloaded attachments:',
        fileLines,
    ];

    if (logcatLines.length > 0) {
        sections.push('Consolidated logcat tmp directories:', ...logcatLines);
    }

    if (ctx.bugLog?.priorContext) {
        const prior = ctx.bugLog.priorContext;
        sections.push('', 'Prior analysis context (reopened / reassigned bug):');
        sections.push(`- Previous BugLog directory: ${prior.previousDir}`);
        if (prior.priorReportPath) {
            sections.push(`- Previous report file: ${prior.priorReportPath}`);
        }
        if (prior.priorReportSummary) {
            const compactSummary = prior.priorReportSummary.replace(/\s+/g, ' ').trim();
            sections.push(`- Previous report summary: ${compactSummary}`);
        }
        const deltaHeader =
            prior.priorMaxActionId !== undefined
                ? `New actions since prior analysis (action.id > ${prior.priorMaxActionId}):`
                : 'New actions since prior analysis:';
        sections.push(deltaHeader);
        if (prior.newActions.length === 0) {
            sections.push('- (none)');
        } else {
            for (const action of prior.newActions) {
                const extraSuffix = action.extra?.trim() ? ` (${action.extra.trim()})` : '';
                const commentPreview = action.comment
                    .replace(/<[^>]+>/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 160);
                sections.push(
                    `- #${action.id} [${action.date}] ${action.actor} - ${action.action}${extraSuffix}${commentPreview ? `: ${commentPreview}` : ''}`,
                );
            }
        }
    }

    sections.push(
        '',
        'Instructions:',
        '1. Read bug.md first to understand the bug summary, circulation actions, inline screenshots (./media/), and extracted log paths.',
        '2. For large logs (especially timestamped files under logcat/tmp/), DO NOT read entire log directories or giant files into context; pick only timestamped .log files around the fault time or filter with grep/rg.',
        '3. Prefer built-in read/grep/glob/list tools whenever possible. When using shell commands, run ONLY simple read-only commands (ls, grep, rg, head, tail, sed -n \'<start>,<end>p\', find, git log/show/diff/status/blame) joined by &&, ;, ||, or |. NEVER use for/while loops, subshells, $(), backticks, or output redirection to files (only 2>/dev/null and 2>&1 are permitted), otherwise the permission guard will reject the command and abort the turn.',
        '4. Stay strictly read-only: NEVER call write/edit tools or attempt to create report.md directly. Return your structured report directly as your reply; BugRCA will automatically persist it to report.md and deliver it to Feishu.',
        RCA_INITIAL_OUTPUT_INSTRUCTIONS,
    );

    return sections.join('\n');
}

/**
 * Builds the fallback follow-up prompt used when resuming a bug session without ACP `loadSession`.
 */
export function defaultFallbackPrompt(ctx: FallbackPromptContext): string {
    const parts: string[] = [
        `Continuing analysis for ZenTao Bug #${ctx.session.bugId}: ${ctx.session.title}`,
    ];
    if (ctx.session.bugLogDir) {
        parts.push(`BugLog directory: ${ctx.session.bugLogDir}`);
    }
    if (ctx.session.summary) {
        parts.push(`Previous analysis summary:\n${ctx.session.summary}`);
    }
    parts.push(`User follow-up:\n${ctx.userPrompt}`);
    parts.push(RCA_FOLLOWUP_OUTPUT_INSTRUCTIONS);
    return parts.join('\n\n');
}
