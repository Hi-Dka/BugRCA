import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_DETAIL_SEPARATOR,
    buildFallbackPromptFromTemplate,
    buildInitialPromptFromTemplate,
    buildResumePromptFromTemplate,
    defaultFallbackPrompt,
    defaultInitialPrompt,
    extractFinalResponseFromPromptResult,
    renderPromptTemplate,
    splitReportForCollapsiblePanel,
    stripDetailSeparator,
    stripReportFileHeader,
} from '@bugrca/client';
import { toBugId } from '@bugrca/client';

test('renderPromptTemplate performs single-pass interpolation without re-expanding substituted values', () => {
    const rendered = renderPromptTemplate(
        'Bug #{{ bugId }}: {{bugTitle}}\nTemplate:\n{{reportTemplate}}\nUnknown: {{keepMe}}',
        {
            bugId: '42',
            bugTitle: 'Crash when {{reportTemplate}} appears in title',
            reportTemplate: '## Summary\n<!-- detail -->\n## Details',
        },
    );

    assert.equal(
        rendered,
        [
            'Bug #42: Crash when {{reportTemplate}} appears in title',
            'Template:',
            '## Summary',
            '<!-- detail -->',
            '## Details',
            'Unknown: {{keepMe}}',
        ].join('\n'),
    );
});

test('prompt builders render user templates cleanly and keep default fallbacks free of hardcoded domain rules', () => {
    const bugId = toBugId(90001);
    const initialCtx = {
        bugId,
        detail: {
            bug: {
                id: bugId,
                title: 'Login button unresponsive',
                status: 'active',
                steps: '<p>click</p>',
                openedBuild: 'trunk',
                files: {},
            },
            actions: [],
        },
        worktreePath: '/tmp/wt-90001',
        bugLogDir: '/tmp/BugLog/90001/20261229-120000',
        downloadedFiles: ['/tmp/BugLog/90001/20261229-120000/log/app.log'],
    };

    const customInitial = buildInitialPromptFromTemplate(
        {
            initial:
                'Investigate #{{bugId}} ({{bugTitle}}) in {{worktreePath}}\nRead {{bugMdPath}}\nWrite {{reportMdPath}}\nSep={{detailSeparator}}\n\n{{reportTemplate}}',
            reportTemplate: '## Brief\n<!-- more -->\n## Evidence',
            detailSeparator: '<!-- more -->',
        },
        initialCtx,
    );
    assert.match(customInitial, /Investigate #90001 \(Login button unresponsive\) in \/tmp\/wt-90001/);
    assert.match(customInitial, /Read \/tmp\/BugLog\/90001\/20261229-120000\/bug\.md/);
    assert.match(customInitial, /Write \/tmp\/BugLog\/90001\/20261229-120000\/report\.md/);
    assert.match(customInitial, /Sep=<!-- more -->/);
    assert.match(customInitial, /## Brief\n<!-- more -->\n## Evidence/);

    const customFallback = buildFallbackPromptFromTemplate(
        {
            followup: 'Bug {{bugId}} ({{bugTitle}}): {{userPrompt}} [prev={{previousSummary}} report={{reportMdPath}}]',
        },
        {
            session: {
                bugId,
                title: 'Login button unresponsive',
                status: 'active',
                triggerSource: 'feishu',
                trackAssigntome: false,
                provider: 'opencode',
                bugLogDir: '/tmp/BugLog/90001/20261229-120000',
                summary: 'Token expired.',
                createdAt: '2026-12-29T00:00:00.000Z',
                updatedAt: '2026-12-29T00:00:00.000Z',
            },
            userPrompt: 'Where is token refreshed?',
        },
    );
    assert.equal(
        customFallback,
        'Bug 90001 (Login button unresponsive): Where is token refreshed? [prev=Token expired. report=/tmp/BugLog/90001/20261229-120000/report.md]',
    );

    const customResumeAnalysis = buildResumePromptFromTemplate(
        {
            resumeAnalysis: 'Resume #{{bugId}} -> {{reportMdPath}} using:\n{{reportTemplate}}',
            reportTemplate: '## Brief\n<!-- detail -->\n## Evidence',
        },
        'resume_analysis',
        {
            bugId,
            title: 'Login button unresponsive',
            bugLogDir: '/tmp/BugLog/90001/20261229-120000',
        },
    );
    assert.equal(
        customResumeAnalysis,
        'Resume #90001 -> /tmp/BugLog/90001/20261229-120000/report.md using:\n## Brief\n<!-- detail -->\n## Evidence',
    );

    const customResumeFollowup = buildResumePromptFromTemplate(
        { resumeFollowup: 'Finish reply for #{{bugId}}' },
        'resume_followup',
        { bugId, title: 'Login button unresponsive' },
    );
    assert.equal(customResumeFollowup, 'Finish reply for #90001');

    // Data-only default fallbacks must NOT contain hardcoded project examples or report contracts
    const fallbackInitial = defaultInitialPrompt(initialCtx);
    assert.match(fallbackInitial, /Bug #90001: Login button unresponsive/);
    assert.doesNotMatch(fallbackInitial, /si46922|结论摘要|Card JSON 2\.0/);

    const fallbackFollowup = defaultFallbackPrompt({
        session: {
            bugId,
            title: 'Login button unresponsive',
            status: 'active',
            triggerSource: 'feishu',
            trackAssigntome: false,
            provider: 'opencode',
            createdAt: '2026-12-29T00:00:00.000Z',
            updatedAt: '2026-12-29T00:00:00.000Z',
        },
        userPrompt: 'Why?',
    });
    assert.match(fallbackFollowup, /User follow-up:\nWhy\?/);
    assert.doesNotMatch(fallbackFollowup, /Card JSON 2\.0|<= 60/);
});

test('extractFinalResponseFromPromptResult uses pure ACP tool-call boundaries with safe fallback', () => {
    const postTool = extractFinalResponseFromPromptResult({
        text: 'step 1\nstep 2\nFinal answer with `code()`.',
        updates: [
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step 1' } },
            { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read', kind: 'read', status: 'completed' },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step 2' } },
            { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
            {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '  Final answer with `code()`.  ' },
            },
        ],
    });
    assert.equal(postTool, 'Final answer with `code()`.');

    // Trailing tool_call_update with no text after it falls back cleanly to promptResult.text.trim()
    const trailingTool = extractFinalResponseFromPromptResult({
        text: '  Complete report emitted before late tool_call_update.  ',
        updates: [
            {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Complete report emitted before late tool_call_update.' },
            },
            { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' },
        ],
    });
    assert.equal(trailingTool, 'Complete report emitted before late tool_call_update.');
});

test('splitReportForCollapsiblePanel splits on explicit detailSeparator and falls back to plain budget safely', () => {
    // 1. Explicit separator splits deterministically, ignoring markers inside fenced blocks
    const withMarker = [
        '## Summary',
        'Short root cause with `foo()`.',
        '',
        '```md',
        DEFAULT_DETAIL_SEPARATOR,
        '```',
        '',
        DEFAULT_DETAIL_SEPARATOR,
        '',
        '## Details',
        '- Line 1',
        '- Line 2',
    ].join('\n');

    const explicitSplit = splitReportForCollapsiblePanel(withMarker, {
        minCollapseChars: 1000,
        minCollapseLines: 50,
        maxBriefChars: 200,
        maxBriefLines: 4,
    });
    assert.equal(explicitSplit.collapsible, true);
    assert.match(explicitSplit.leadMarkdown, /```md\n<!-- detail -->\n```/);
    assert.equal(explicitSplit.detailMarkdown, '## Details\n- Line 1\n- Line 2');

    // stripDetailSeparator removes only the standalone separator outside fences
    const stripped = stripDetailSeparator(withMarker);
    assert.match(stripped, /```md\n<!-- detail -->\n```/);
    assert.doesNotMatch(stripped, /\n<!-- detail -->\n\n## Details/);

    // 2. Plain threshold fallback closes and reopens active fenced code blocks cleanly
    const fencedLong = [
        'Lead intro line.',
        '```ts',
        'const a = 1;',
        'const b = 2;',
        'const c = 3;',
        'const d = 4;',
        'const e = 5;',
        '```',
    ].join('\n');
    const budgetSplit = splitReportForCollapsiblePanel(fencedLong, {
        minCollapseChars: 20,
        minCollapseLines: 3,
        maxBriefChars: 45,
        maxBriefLines: 4,
    });
    assert.equal(budgetSplit.collapsible, true);
    assert.equal((budgetSplit.leadMarkdown.match(/```/g) ?? []).length % 2, 0);
    assert.equal(((budgetSplit.detailMarkdown ?? '').match(/```/g) ?? []).length % 2, 0);

    // 3. stripReportFileHeader strips auto-generated report.md header metadata cleanly
    const onDisk = [
        '# Bug #100 RCA 分析报告',
        '',
        '- **标题：** Example',
        '- **生成时间：** 2026-12-29 12:00:00',
        '- **分析状态：** 已完成',
        '',
        'Root cause summary.',
        '',
        DEFAULT_DETAIL_SEPARATOR,
        '',
        'Detailed logs.',
    ].join('\n');
    assert.equal(stripReportFileHeader(onDisk), `Root cause summary.\n\n${DEFAULT_DETAIL_SEPARATOR}\n\nDetailed logs.`);
});
