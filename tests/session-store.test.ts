import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BugSessionStore, SessionError } from '@bugrca/client';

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

        // parentId takes precedence over rootId/threadId when pointing to a specific bug card
        store.claimForOpen({
            bugId: 46000,
            title: 'Separate quoted bug',
            triggerSource: 'feishu',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-46000',
            worktreePath: '/tmp/wt/bug-46000',
        });
        store.bindFeishuMessage(
            {
                messageId: 'om_direct_card_46000',
                chatId: 'oc_p2p_1',
                chatType: 'p2p',
                bugId: 46000,
            },
            '2026-12-17T04:10:00.000Z',
        );
        assert.equal(
            store.findFeishuBinding({
                parentId: 'om_direct_card_46000',
                rootId: 'om_card_1',
                threadId: 'omt_thread_1',
            })?.bugId,
            46000,
        );
        // Falls back to rootId when parentId is not bound
        assert.equal(
            store.findFeishuBinding({
                parentId: 'om_unbound_mid',
                rootId: 'om_card_1',
                threadId: 'omt_thread_1',
            })?.bugId,
            45999,
        );
    } finally {
        store.close();
    }
});

test('BugSessionStore handles force/force_closed transitions and allowForceReopen guards', () => {
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        store.claimForOpen({
            bugId: 59888,
            title: 'Force lifecycle bug',
            triggerSource: 'feishu',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-59888',
            worktreePath: '/tmp/wt/bug-59888',
        });

        // Cannot promote while analyzing
        assert.throws(
            () => store.promoteToForce(59888),
            (err: unknown) => err instanceof SessionError && err.kind === 'state',
        );

        store.markActive(59888, {
            agentSessionId: 'acp-59888',
            summary: 'Initial summary',
            now: '2026-12-17T05:00:00.000Z',
        });

        // Promote active -> force (idempotent on second call)
        const promoted = store.promoteToForce(59888, '2026-12-17T05:01:00.000Z');
        assert.equal(promoted.promoted, true);
        assert.equal(promoted.session.status, 'force');
        assert.equal(store.listActiveSessions().length, 0);

        const promotedAgain = store.promoteToForce(59888, '2026-12-17T05:02:00.000Z');
        assert.equal(promotedAgain.promoted, false);
        assert.equal(promotedAgain.session.status, 'force');

        // Re-entry guard blocks claiming while status is force
        const claimWhileForce = store.claimForOpen({
            bugId: 59888,
            title: 'Force lifecycle bug',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-59888',
            worktreePath: '/tmp/wt/bug-59888',
            allowForceReopen: true,
        });
        assert.equal(claimWhileForce.claimed, false);
        assert.equal(claimWhileForce.session.status, 'force');

        // Mark force_closed
        const forceClosed = store.markClosed(59888, {
            status: 'force_closed',
            now: '2026-12-17T05:05:00.000Z',
        });
        assert.equal(forceClosed.status, 'force_closed');
        assert.equal(forceClosed.closedAt, '2026-12-17T05:05:00.000Z');

        // Normal claimForOpen cannot reopen force_closed
        const normalClaim = store.claimForOpen({
            bugId: 59888,
            title: 'Force lifecycle bug',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-59888',
            worktreePath: '/tmp/wt/bug-59888',
        });
        assert.equal(normalClaim.claimed, false);
        assert.equal(normalClaim.session.status, 'force_closed');

        // allowForceReopen claims force_closed and can mark directly as force
        const forceClaim = store.claimForOpen({
            bugId: 59888,
            title: 'Force lifecycle bug (reopened)',
            triggerSource: 'feishu',
            trackAssigntome: false,
            provider: 'opencode',
            branchName: 'rca/bug-59888',
            worktreePath: '/tmp/wt/bug-59888',
            allowForceReopen: true,
        });
        assert.equal(forceClaim.claimed, true);
        if (!forceClaim.claimed) throw new Error('expected force claim');
        assert.equal(forceClaim.isReopen, true);

        const forced = store.markActive(59888, {
            agentSessionId: 'acp-59888-v2',
            status: 'force',
            summary: 'Forced summary',
        });
        assert.equal(forced.status, 'force');
        assert.equal(forced.agentSessionId, 'acp-59888-v2');
    } finally {
        store.close();
    }
});

test('BugSessionStore migrates legacy 4-state bug_sessions CHECK constraint without dropping feishu_bindings', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-migrate-'));
    const dbPath = path.join(tmpDir, 'legacy.sqlite');
    try {
        const legacyDb = new DatabaseSync(dbPath);
        legacyDb.exec(`
            PRAGMA foreign_keys = ON;
            CREATE TABLE bug_sessions (
                bug_id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('analyzing', 'active', 'closed', 'failed')),
                trigger_source TEXT NOT NULL CHECK (trigger_source IN ('poller', 'feishu', 'manual')),
                track_assigntome INTEGER NOT NULL CHECK (track_assigntome IN (0, 1)),
                zentao_status TEXT,
                assigned_to TEXT,
                provider TEXT NOT NULL CHECK (provider IN ('opencode', 'agy')),
                agent_session_id TEXT,
                branch_name TEXT,
                worktree_path TEXT,
                bug_log_dir TEXT,
                summary TEXT,
                error_message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                closed_at TEXT
            );
            CREATE INDEX idx_bug_sessions_status ON bug_sessions (status);
            CREATE TABLE feishu_bindings (
                message_id TEXT PRIMARY KEY,
                root_id TEXT,
                thread_id TEXT,
                chat_id TEXT NOT NULL,
                chat_type TEXT NOT NULL,
                bug_id INTEGER NOT NULL REFERENCES bug_sessions(bug_id) ON DELETE CASCADE,
                created_at TEXT NOT NULL
            );
            INSERT INTO bug_sessions (
                bug_id, title, status, trigger_source, track_assigntome, provider,
                agent_session_id, branch_name, worktree_path, created_at, updated_at
            ) VALUES (
                50001, 'Legacy bug', 'active', 'feishu', 0, 'opencode',
                'acp-legacy', 'rca/bug-50001', '/tmp/wt/bug-50001',
                '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z'
            );
            INSERT INTO feishu_bindings (
                message_id, root_id, thread_id, chat_id, chat_type, bug_id, created_at
            ) VALUES (
                'om_legacy_1', 'om_legacy_1', 'omt_legacy_1', 'oc_1', 'p2p', 50001,
                '2026-12-16T00:01:00.000Z'
            );
        `);
        legacyDb.close();

        const store = new BugSessionStore({ dbPath });
        try {
            const migrated = store.getSession(50001);
            assert.equal(migrated?.title, 'Legacy bug');
            assert.equal(migrated?.status, 'active');

            // FK-referenced feishu_bindings must remain intact after table rebuild
            const bindings = store.listFeishuBindingsByBugId(50001);
            assert.equal(bindings.length, 1);
            assert.equal(bindings[0]?.messageId, 'om_legacy_1');

            // Migrated table accepts force and force_closed
            const promoted = store.promoteToForce(50001);
            assert.equal(promoted.session.status, 'force');
            const forceClosed = store.markClosed(50001, { status: 'force_closed' });
            assert.equal(forceClosed.status, 'force_closed');
        } finally {
            store.close();
        }
    } finally {
        await rm(tmpDir, { recursive: true, force: true });
    }
});

test('BugSessionStore upgrades 6-state bug_sessions without initial_stop_reason and persists initialStopReason', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-migrate-stop-reason-'));
    const dbPath = path.join(tmpDir, 'v2.sqlite');
    try {
        const prevDb = new DatabaseSync(dbPath);
        prevDb.exec(`
            CREATE TABLE bug_sessions (
                bug_id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('analyzing', 'active', 'force', 'closed', 'force_closed', 'failed')),
                trigger_source TEXT NOT NULL CHECK (trigger_source IN ('poller', 'feishu', 'manual')),
                track_assigntome INTEGER NOT NULL CHECK (track_assigntome IN (0, 1)),
                zentao_status TEXT,
                assigned_to TEXT,
                provider TEXT NOT NULL CHECK (provider IN ('opencode', 'agy')),
                agent_session_id TEXT,
                branch_name TEXT,
                worktree_path TEXT,
                bug_log_dir TEXT,
                summary TEXT,
                error_message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                closed_at TEXT
            );
            INSERT INTO bug_sessions (
                bug_id, title, status, trigger_source, track_assigntome, provider,
                agent_session_id, branch_name, worktree_path, summary, created_at, updated_at
            ) VALUES (
                50002, 'Pre-migration bug', 'active', 'feishu', 1, 'opencode',
                'acp-old', 'rca/bug-50002', '/tmp/wt/bug-50002', 'Initial summary',
                '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z'
            );
        `);
        prevDb.close();

        const store = new BugSessionStore({ dbPath });
        try {
            const existing = store.getSession(50002);
            assert.equal(existing?.summary, 'Initial summary');
            assert.equal(existing?.initialStopReason, undefined);

            const updated = store.updateTurnResult(50002, {
                initialStopReason: 'end_turn',
                summary: 'Completed summary',
            });
            assert.equal(updated.initialStopReason, 'end_turn');
            assert.equal(updated.summary, 'Completed summary');

            store.claimForOpen({
                bugId: 50003,
                title: 'New bug',
                triggerSource: 'feishu',
                trackAssigntome: true,
                provider: 'opencode',
                branchName: 'rca/bug-50003',
                worktreePath: '/tmp/wt/bug-50003',
            });
            const active = store.markActive(50003, {
                agentSessionId: 'acp-50003',
                summary: 'Partial',
                initialStopReason: 'cancelled',
            });
            assert.equal(active.initialStopReason, 'cancelled');

            store.markClosed(50003);
            store.claimForOpen({
                bugId: 50003,
                title: 'Reopened bug',
                triggerSource: 'feishu',
                trackAssigntome: true,
                provider: 'opencode',
                branchName: 'rca/bug-50003',
                worktreePath: '/tmp/wt/bug-50003',
            });
            assert.equal(store.getSession(50003)?.initialStopReason, undefined);
        } finally {
            store.close();
        }
    } finally {
        await rm(tmpDir, { recursive: true, force: true });
    }
});

test('BugSessionStore persists claude, codex, and custom ACP providers and rejects blank provider', () => {
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        for (const [bugId, rawProvider, expectedProvider] of [
            [60001, 'claude', 'claude'],
            [60002, 'codex', 'codex'],
            [60003, '  my-custom-acp  ', 'my-custom-acp'],
        ] as const) {
            const claimed = store.claimForOpen({
                bugId,
                title: `Bug ${bugId}`,
                triggerSource: 'feishu',
                trackAssigntome: false,
                provider: rawProvider,
                branchName: `rca/bug-${bugId}`,
                worktreePath: `/tmp/wt/bug-${bugId}`,
            });
            assert.equal(claimed.claimed, true);
            assert.equal(claimed.session.provider, expectedProvider);
            assert.equal(store.getSession(bugId)?.provider, expectedProvider);
        }

        // Reopen with a different provider updates provider cleanly
        store.markClosed(60001);
        const reopened = store.claimForOpen({
            bugId: 60001,
            title: 'Bug 60001 reopened',
            triggerSource: 'manual',
            trackAssigntome: false,
            provider: 'codex',
            branchName: 'rca/bug-60001',
            worktreePath: '/tmp/wt/bug-60001',
        });
        assert.equal(reopened.claimed, true);
        assert.equal(reopened.isReopen, true);
        assert.equal(reopened.session.provider, 'codex');

        assert.throws(
            () =>
                store.claimForOpen({
                    bugId: 60004,
                    title: 'Blank provider bug',
                    triggerSource: 'manual',
                    trackAssigntome: false,
                    provider: '   ',
                    branchName: 'rca/bug-60004',
                    worktreePath: '/tmp/wt/bug-60004',
                }),
            (err: unknown) => err instanceof SessionError && err.kind === 'validation',
        );
    } finally {
        store.close();
    }
});

test('BugSessionStore losslessly migrates 6-state DB with provider CHECK constraint preserving initial_stop_reason and feishu_bindings', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-migrate-provider-'));
    const dbPath = path.join(tmpDir, 'v3.sqlite');
    try {
        const prevDb = new DatabaseSync(dbPath);
        prevDb.exec(`
            PRAGMA foreign_keys = ON;
            CREATE TABLE bug_sessions (
                bug_id INTEGER PRIMARY KEY,
                title TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('analyzing', 'active', 'force', 'closed', 'force_closed', 'failed')),
                trigger_source TEXT NOT NULL CHECK (trigger_source IN ('poller', 'feishu', 'manual')),
                track_assigntome INTEGER NOT NULL CHECK (track_assigntome IN (0, 1)),
                zentao_status TEXT,
                assigned_to TEXT,
                provider TEXT NOT NULL CHECK (provider IN ('opencode', 'agy')),
                agent_session_id TEXT,
                branch_name TEXT,
                worktree_path TEXT,
                bug_log_dir TEXT,
                summary TEXT,
                initial_stop_reason TEXT,
                error_message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                closed_at TEXT
            );
            CREATE INDEX idx_bug_sessions_status ON bug_sessions (status);
            CREATE TABLE feishu_bindings (
                message_id TEXT PRIMARY KEY,
                root_id TEXT,
                thread_id TEXT,
                chat_id TEXT NOT NULL,
                chat_type TEXT NOT NULL,
                bug_id INTEGER NOT NULL REFERENCES bug_sessions(bug_id) ON DELETE CASCADE,
                created_at TEXT NOT NULL
            );
            INSERT INTO bug_sessions (
                bug_id, title, status, trigger_source, track_assigntome, provider,
                agent_session_id, branch_name, worktree_path, summary, initial_stop_reason,
                created_at, updated_at
            ) VALUES (
                70001, 'Existing v2 bug', 'active', 'feishu', 1, 'opencode',
                'acp-70001', 'rca/bug-70001', '/tmp/wt/bug-70001', 'Saved summary', 'end_turn',
                '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
            );
            INSERT INTO feishu_bindings (
                message_id, root_id, thread_id, chat_id, chat_type, bug_id, created_at
            ) VALUES (
                'om_v3_1', 'om_v3_1', 'omt_v3_1', 'oc_1', 'group', 70001,
                '2026-12-20T00:01:00.000Z'
            );
        `);
        prevDb.close();

        const store = new BugSessionStore({ dbPath });
        try {
            assert.equal(store.getUserVersion(), 1);
            const existing = store.getSession(70001);
            assert.equal(existing?.title, 'Existing v2 bug');
            assert.equal(existing?.provider, 'opencode');
            assert.equal(existing?.summary, 'Saved summary');
            assert.equal(existing?.initialStopReason, 'end_turn');

            const bindings = store.listFeishuBindingsByBugId(70001);
            assert.equal(bindings.length, 1);
            assert.equal(bindings[0]?.messageId, 'om_v3_1');

            // Migrated table accepts claude, codex, and custom providers
            const claimedClaude = store.claimForOpen({
                bugId: 70002,
                title: 'Claude bug',
                triggerSource: 'feishu',
                trackAssigntome: false,
                provider: 'claude',
                branchName: 'rca/bug-70002',
                worktreePath: '/tmp/wt/bug-70002',
            });
            assert.equal(claimedClaude.session.provider, 'claude');

            const claimedCustom = store.claimForOpen({
                bugId: 70003,
                title: 'Custom ACP bug',
                triggerSource: 'manual',
                trackAssigntome: false,
                provider: 'custom-acp',
                branchName: 'rca/bug-70003',
                worktreePath: '/tmp/wt/bug-70003',
            });
            assert.equal(claimedCustom.session.provider, 'custom-acp');
        } finally {
            store.close();
        }
    } finally {
        await rm(tmpDir, { recursive: true, force: true });
    }
});
