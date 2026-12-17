import test from 'node:test';
import assert from 'node:assert/strict';
import { BugSessionStore, SessionError } from '../src/session';

test('BugSessionStore claims new bugs, guards analyzing/active re-entry, and allows reopening closed/failed bugs', () => {
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const firstClaim = store.claimForOpen({
            bugId: 45988,
            title: 'Crash on startup',
            triggerSource: 'feishu',
            trackAssigntome: false,
            provider: 'opencode',
            branchName: 'rca/bug-45988',
            worktreePath: '/tmp/wt/bug-45988',
            now: '2026-12-17T01:00:00.000Z',
        });

        assert.equal(firstClaim.claimed, true);
        if (!firstClaim.claimed) throw new Error('expected claim');
        assert.equal(firstClaim.isReopen, false);
        assert.equal(firstClaim.session.status, 'analyzing');
        assert.equal(firstClaim.session.trackAssigntome, false);
        assert.equal('agentSessionId' in firstClaim.session, false);

        // Duplicate open while analyzing is rejected by re-entry guard
        const whileAnalyzing = store.claimForOpen({
            bugId: 45988,
            title: 'Crash on startup',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-45988',
            worktreePath: '/tmp/wt/bug-45988',
        });
        assert.equal(whileAnalyzing.claimed, false);
        assert.equal(whileAnalyzing.session.status, 'analyzing');

        // Provisioning details + transition to active
        store.updateProvisionedDetails(45988, {
            zentaoStatus: 'active',
            assignedTo: 'alice',
            bugLogDir: '/tmp/wt/bug-45988/BugLog/45988/20261217-090000',
            now: '2026-12-17T01:01:00.000Z',
        });
        const active = store.markActive(45988, {
            agentSessionId: 'acp-sess-1',
            summary: 'Initial RCA summary',
            now: '2026-12-17T01:02:00.000Z',
        });
        assert.equal(active.status, 'active');
        assert.equal(active.agentSessionId, 'acp-sess-1');
        assert.equal(active.assignedTo, 'alice');
        assert.equal(active.summary, 'Initial RCA summary');

        // Duplicate open while active is also guarded
        const whileActive = store.claimForOpen({
            bugId: 45988,
            title: 'Crash on startup',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-45988',
            worktreePath: '/tmp/wt/bug-45988',
        });
        assert.equal(whileActive.claimed, false);
        assert.equal(whileActive.session.status, 'active');

        assert.equal(store.listActiveSessions().length, 1);

        // Close session clears active paths and allows subsequent reopen
        const closed = store.markClosed(45988, {
            zentaoStatus: 'closed',
            assignedTo: 'closed',
            now: '2026-12-17T02:00:00.000Z',
        });
        assert.equal(closed.status, 'closed');
        assert.equal(closed.closedAt, '2026-12-17T02:00:00.000Z');
        assert.equal('worktreePath' in closed, false);
        assert.equal('branchName' in closed, false);
        assert.equal(store.listActiveSessions().length, 0);

        const reopen = store.claimForOpen({
            bugId: 45988,
            title: 'Crash on startup (reopened)',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'agy',
            branchName: 'rca/bug-45988',
            worktreePath: '/tmp/wt/bug-45988',
            now: '2026-12-17T03:00:00.000Z',
        });
        assert.equal(reopen.claimed, true);
        if (!reopen.claimed) throw new Error('expected reopen');
        assert.equal(reopen.isReopen, true);
        assert.equal(reopen.session.status, 'analyzing');
        assert.equal(reopen.session.provider, 'agy');
        assert.equal(reopen.session.trackAssigntome, true);
        assert.equal(reopen.session.createdAt, '2026-12-17T01:00:00.000Z');
        assert.equal('closedAt' in reopen.session, false);
        assert.equal('agentSessionId' in reopen.session, false);

        // Failed session can also be reopened
        const failed = store.markFailed(45988, {
            errorMessage: 'ZenTao timeout',
            clearWorkspacePaths: true,
        });
        assert.equal(failed.status, 'failed');
        assert.equal(failed.errorMessage, 'ZenTao timeout');

        const afterFailed = store.claimForOpen({
            bugId: 45988,
            title: 'Crash on startup (retry)',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-45988',
            worktreePath: '/tmp/wt/bug-45988',
        });
        assert.equal(afterFailed.claimed, true);
    } finally {
        store.close();
    }
});

test('BugSessionStore persists and queries feishu_bindings by messageId, rootId, and threadId', () => {
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        // Binding to nonexistent bug throws not_found
        assert.throws(
            () =>
                store.bindFeishuMessage({
                    messageId: 'om_missing',
                    chatId: 'oc_1',
                    chatType: 'group',
                    bugId: 99999,
                }),
            (err: unknown) => err instanceof SessionError && err.kind === 'not_found',
        );

        store.claimForOpen({
            bugId: 45999,
            title: 'Memory leak',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-45999',
            worktreePath: '/tmp/wt/bug-45999',
        });

        const binding1 = store.bindFeishuMessage(
            {
                messageId: 'om_card_1',
                rootId: 'om_card_1',
                threadId: 'omt_thread_1',
                chatId: 'oc_group_1',
                chatType: 'group',
                bugId: 45999,
            },
            '2026-12-17T04:00:00.000Z',
        );
        assert.equal(binding1.bugId, 45999);
        assert.equal(binding1.rootId, 'om_card_1');

        const binding2 = store.bindFeishuMessage(
            {
                messageId: 'om_reply_2',
                rootId: 'om_card_1',
                threadId: 'omt_thread_1',
                chatId: 'oc_group_1',
                chatType: 'group',
                bugId: 45999,
            },
            '2026-12-17T04:05:00.000Z',
        );

        assert.equal(store.findByFeishuMessageId('om_card_1')?.bugId, 45999);
        assert.equal(store.findFeishuBinding({ rootId: 'om_card_1' })?.messageId, binding2.messageId);
        assert.equal(
            store.findFeishuBinding({ threadId: 'omt_thread_1' })?.bugId,
            45999,
        );
        assert.equal(store.findFeishuBinding({ messageId: 'om_unknown' }), undefined);
        assert.equal(store.listFeishuBindingsByBugId(45999).length, 2);
    } finally {
        store.close();
    }
});
