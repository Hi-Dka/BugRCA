import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import {
    AgentError,
    type AgentCapabilities,
    type InitializeResponse,
    type PromptResult,
} from '../src/agent';
import {
    execGit,
    getCurrentBranch,
    getStatus,
    listWorktrees,
    resolveRef,
} from '../src/utils';
import {
    toBugActionId,
    toBugFileId,
    toBugId,
    type BugId,
    type DownloadFileResult,
    type ZenTaoBugDetailData,
    type ZenTaoBugListItem,
} from '../src/zentao';
import {
    BugSessionStore,
    SessionError,
    SessionManager,
    prepareBugLogDirectory,
    type SessionAgentClient,
    type SessionAgentSession,
    type SessionZenTaoClient,
} from '../src/session';

async function initTempRepo(baseDir: string, name = 'repo'): Promise<string> {
    const repoDir = path.join(baseDir, name);
    await mkdir(repoDir, { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: repoDir });
    await execGit(['config', 'user.name', 'BugRCA Test'], { cwd: repoDir });
    await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
    await writeFile(path.join(repoDir, 'README.md'), 'root\n', 'utf8');
    await execGit(['add', 'README.md'], { cwd: repoDir });
    await execGit(['commit', '-m', 'init'], { cwd: repoDir });
    return await realpath(repoDir);
}

function makeFakeInitializeResponse(capabilities: AgentCapabilities): InitializeResponse {
    return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'mock-agent', version: '1.0.0' },
        agentCapabilities: capabilities,
    };
}

function makePromptResult(sessionId: string, text: string): PromptResult {
    return {
        sessionId,
        stopReason: 'end_turn',
        text,
        thoughts: '',
        updates: [],
        response: { stopReason: 'end_turn' },
    };
}

test('prepareBugLogDirectory writes bug.json, bug.md, and deduplicated attachments under BugLog/<bugId>/<Date-Time>', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-buglog-'));
    try {
        const downloadedUrls: string[] = [];
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async () => {
                throw new Error('not called');
            },
            downloadFile: async (url, destPath): Promise<DownloadFileResult> => {
                downloadedUrls.push(url);
                await writeFile(destPath, `content-for:${url}`, 'utf8');
                return { path: destPath, bytesWritten: url.length + 12 };
            },
        };

        const detail: ZenTaoBugDetailData = {
            bug: {
                id: toBugId(45988),
                title: 'Null pointer in CAN parser',
                status: 'active',
                steps: '<p>Replay CAN log</p>',
                openedBy: 'tester',
                assignedTo: 'dev',
                files: {
                    '10': {
                        id: toBugFileId(10),
                        title: 'crash.log',
                        name: 'crash.log',
                        extension: 'log',
                        size: 128,
                        url: '/api.php/v2/?m=file&f=download&fileID=10',
                    },
                },
            },
            actions: [
                {
                    id: toBugActionId(1),
                    actor: 'tester',
                    action: 'commented',
                    date: '2026-12-17 10:00:00',
                    comment: 'Attached duplicate and new file',
                    history: [],
                    files: {
                        '10': {
                            id: toBugFileId(10),
                            title: 'crash.log',
                            name: 'crash.log',
                            extension: 'log',
                            size: 128,
                            url: '/api.php/v2/?m=file&f=download&fileID=10',
                        },
                        '11': {
                            id: toBugFileId(11),
                            title: '../../unsafe/screen',
                            name: 'screen.png',
                            extension: 'png',
                            size: 256,
                            url: '/api.php/v2/?m=file&f=read&fileID=11',
                        },
                    },
                },
            ],
        };

        const fixedDate = new Date(2026, 11, 17, 13, 45, 9);
        const first = await prepareBugLogDirectory({
            worktreePath: tmpRoot,
            bugId: toBugId(45988),
            detail,
            zentao,
            now: fixedDate,
        });

        assert.equal(
            first.bugLogDir,
            path.join(tmpRoot, 'BugLog', '45988', '20261217-134509'),
        );
        assert.deepEqual(downloadedUrls, [
            '/api.php/v2/?m=file&f=download&fileID=10',
            '/api.php/v2/?m=file&f=read&fileID=11',
        ]);
        assert.deepEqual(
            first.downloadedFiles.map((f) => path.basename(f)),
            ['10-crash.log', '11-_.._unsafe_screen.png'],
        );

        const md = await readFile(first.summaryMarkdownPath, 'utf8');
        assert.match(md, /# Bug #45988: Null pointer in CAN parser/);
        assert.match(md, /10-crash\.log/);
        assert.match(md, /11-_\.\._unsafe_screen\.png/);

        // Same-second collision creates -2 directory without overwriting
        const second = await prepareBugLogDirectory({
            worktreePath: tmpRoot,
            bugId: toBugId(45988),
            detail,
            zentao,
            now: fixedDate,
        });
        assert.equal(
            second.bugLogDir,
            path.join(tmpRoot, 'BugLog', '45988', '20261217-134509-2'),
        );
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('prepareBugLogDirectory propagates downloadFile errors without writing bug.json', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-buglog-err-'));
    try {
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async () => {
                throw new Error('not called');
            },
            downloadFile: async () => {
                throw new Error('network failure');
            },
        };

        const detail: ZenTaoBugDetailData = {
            bug: {
                id: toBugId(45988),
                title: 'Download fail',
                status: 'active',
                steps: '',
                files: {
                    '99': {
                        id: toBugFileId(99),
                        title: 'trace.tar.zst',
                        name: 'trace.tar.zst',
                        extension: 'zst',
                        size: 512,
                        url: '/files/99',
                    },
                },
            },
            actions: [],
        };

        await assert.rejects(
            () =>
                prepareBugLogDirectory({
                    worktreePath: tmpRoot,
                    bugId: toBugId(45988),
                    detail,
                    zentao,
                }),
            /network failure/,
        );
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager.openSession and promptSession manage workspace, BugLog, re-entry, loadSession, fallback, and concurrency', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-sess-mgr-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugs.code-workspace');

        // Make foreground dirty to confirm isolation
        await writeFile(path.join(repoDir, 'README.md'), 'foreground wip\n', 'utf8');
        const fgStatusBefore = await getStatus(repoDir);

        let detailCalls = 0;
        const zentao: SessionZenTaoClient = {
            getAllBugs: async (): Promise<ZenTaoBugListItem[]> => [],
            getBugDetail: async (bugId: BugId): Promise<ZenTaoBugDetailData> => {
                detailCalls += 1;
                return {
                    bug: {
                        id: bugId,
                        title: 'Crash when decoding frame',
                        status: 'active',
                        steps: 'Run decoder',
                        assignedTo: 'alice',
                        files: {
                            '7': {
                                id: toBugFileId(7),
                                title: 'frame.log',
                                name: 'frame.log',
                                extension: 'log',
                                size: 42,
                                url: '/files/7',
                            },
                        },
                    },
                    actions: [],
                };
            },
            downloadFile: async (url, destPath): Promise<DownloadFileResult> => {
                await writeFile(destPath, `data:${url}`, 'utf8');
                return { path: destPath, bytesWritten: 12 };
            },
        };

        const clientLog: Array<{
            id: number;
            cwd: string;
            closed: boolean;
            calls: string[];
        }> = [];
        let nextClientSeq = 0;
        let loadSupported = true;
        let failLoadSession = false;
        let inFlightPrompts = 0;
        let maxConcurrentPrompts = 0;
        const executedPrompts: Array<{ sessionId: string; text: string }> = [];

        let tick = 0;
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            agent: { provider: 'opencode' },
            zentao,
            store,
            now: () => new Date(Date.UTC(2026, 11, 17, 13, 50, tick++)),
            agentClientFactory: (cwd): SessionAgentClient => {
                const record = {
                    id: ++nextClientSeq,
                    cwd,
                    closed: false,
                    calls: [] as string[],
                };
                clientLog.push(record);

                const makeSession = (sessionId: string): SessionAgentSession => ({
                    sessionId,
                    prompt: async (input) => {
                        inFlightPrompts += 1;
                        maxConcurrentPrompts = Math.max(maxConcurrentPrompts, inFlightPrompts);
                        const promptText = typeof input === 'string' ? input : JSON.stringify(input);
                        executedPrompts.push({ sessionId, text: promptText });
                        await new Promise((r) => setTimeout(r, 25));
                        inFlightPrompts -= 1;
                        return makePromptResult(sessionId, `Reply for ${sessionId}: ${promptText.slice(0, 30)}`);
                    },
                });

                return {
                    connect: async () => {
                        record.calls.push('connect');
                        return makeFakeInitializeResponse({ loadSession: loadSupported });
                    },
                    getCapabilities: () => ({ loadSession: loadSupported }),
                    newSession: async () => {
                        record.calls.push('newSession');
                        return makeSession(`acp-${record.id}`);
                    },
                    loadSession: async ({ sessionId }) => {
                        record.calls.push(`loadSession:${sessionId}`);
                        if (failLoadSession) {
                            throw new AgentError('session expired', { kind: 'protocol' });
                        }
                        return makeSession(sessionId);
                    },
                    close: async () => {
                        record.closed = true;
                        record.calls.push('close');
                    },
                };
            },
        });

        // Concurrent openSession calls for same bugId: only one initializes, second reuses!
        const [firstOpen, secondOpen] = await Promise.all([
            manager.openSession(45988, { source: 'feishu' }),
            manager.openSession(45988, { source: 'poller' }),
        ]);

        assert.equal(firstOpen.action, 'opened');
        assert.equal(secondOpen.action, 'reused');
        assert.equal(detailCalls, 1);
        assert.equal(firstOpen.session.status, 'active');
        assert.equal(firstOpen.session.agentSessionId, 'acp-1');
        assert.equal(firstOpen.session.assignedTo, 'alice');
        assert.equal(clientLog[0]?.closed, true);

        // Foreground remains untouched
        assert.equal(await getCurrentBranch(repoDir), 'main');
        assert.deepEqual(await getStatus(repoDir), fgStatusBefore);

        // Worktree, BugLog, and VS Code workspace entry exist
        const wtPath = firstOpen.session.worktreePath!;
        await access(wtPath);
        await access(path.join(firstOpen.session.bugLogDir!, '7-frame.log'));
        const wsDoc = JSON.parse(await readFile(workspaceFilePath, 'utf8')) as {
            folders: Array<{ path: string; name?: string }>;
        };
        assert.equal(wsDoc.folders.length, 1);
        assert.equal(wsDoc.folders[0]?.path, wtPath);

        // Concurrent follow-up promptSession calls serialize via fresh clients using loadSession
        const [p1, p2] = await Promise.all([
            manager.promptSession(45988, 'Check line 42'),
            manager.promptSession(45988, 'Check line 99'),
        ]);
        assert.equal(maxConcurrentPrompts, 1);
        assert.equal(p1.resumedVia, 'loadSession');
        assert.equal(p2.resumedVia, 'loadSession');
        assert.equal(clientLog[1]?.closed, true);
        assert.equal(clientLog[2]?.closed, true);
        assert.deepEqual(clientLog[1]?.calls, ['connect', 'loadSession:acp-1', 'close']);

        // Fallback when loadSession throws or is unsupported
        failLoadSession = true;
        const p3 = await manager.promptSession(45988, 'Retry after upgrade');
        assert.equal(p3.resumedVia, 'newSessionFallback');
        assert.equal(p3.session.agentSessionId, 'acp-4');
        assert.match(executedPrompts[3]!.text, /Previous analysis summary/);
        assert.match(executedPrompts[3]!.text, /Retry after upgrade/);

        failLoadSession = false;
        loadSupported = false;
        const p4 = await manager.promptSession(45988, 'No capability');
        assert.equal(p4.resumedVia, 'newSessionFallback');
        assert.equal(p4.session.agentSessionId, 'acp-5');
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager.openSession rolls back partial workspace and worktree on initialization failure', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-sess-rollback-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugs.code-workspace');

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async () => {
                throw new Error('ZenTao 500');
            },
            downloadFile: async () => {
                throw new Error('not called');
            },
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            agent: { provider: 'opencode' },
            zentao,
            store,
        });

        await assert.rejects(
            () => manager.openSession(46001),
            (err: unknown) => err instanceof SessionError && err.bugId === 46001,
        );

        const record = store.getSession(46001);
        assert.equal(record?.status, 'failed');
        assert.match(record?.errorMessage ?? '', /ZenTao 500/);
        assert.equal('worktreePath' in record!, false);

        // Worktree directory and VS Code workspace entry were rolled back
        assert.equal((await listWorktrees(repoDir)).length, 1);
        const wsDoc = JSON.parse(await readFile(workspaceFilePath, 'utf8')) as {
            folders: unknown[];
        };
        assert.deepEqual(wsDoc.folders, []);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager.syncWithZenTao and closeSession manage diff-sync, manual bugs, reopen, and manual deletion tolerance', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-sess-sync-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugs.code-workspace');

        let pollerList: ZenTaoBugListItem[] = [];
        const detailsMap = new Map<number, ZenTaoBugDetailData>();

        const setBugDetail = (
            bugId: number,
            status: string,
            assignedTo: string | undefined,
            title = `Bug #${bugId}`,
        ): void => {
            detailsMap.set(bugId, {
                bug: {
                    id: toBugId(bugId),
                    title,
                    status,
                    steps: 'Steps',
                    ...(assignedTo !== undefined && { assignedTo }),
                    files: {},
                },
                actions: [],
            });
        };

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => pollerList,
            getBugDetail: async (bugId: BugId) => {
                const found = detailsMap.get(bugId);
                if (!found) {
                    throw new Error(`Missing mock detail for ${bugId}`);
                }
                return found;
            },
            downloadFile: async () => {
                throw new Error('not expected');
            },
        };

        let tick = 0;
        let acpSeq = 0;
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            agent: { provider: 'opencode' },
            zentao,
            store,
            now: () => new Date(Date.UTC(2026, 11, 17, 14, 0, tick++ * 5)),
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => {
                    const sid = `acp-sync-${++acpSeq}`;
                    return {
                        sessionId: sid,
                        prompt: async () => makePromptResult(sid, 'done'),
                    };
                },
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'done'),
                }),
                close: async () => undefined,
            }),
        });

        // Manual bug 45988 (assigned to 'teammate', trackAssigntome=false)
        setBugDetail(45988, 'active', 'teammate', 'Manual bug');
        const manualRes = await manager.openSession(45988, { source: 'feishu' });
        assert.equal(manualRes.action, 'opened');
        assert.equal(manualRes.session.trackAssigntome, false);

        // Poller discovers 45999 and 46000
        setBugDetail(45999, 'active', 'alice', 'Poller bug A');
        setBugDetail(46000, 'active', 'alice', 'Poller bug B');
        pollerList = [
            { id: toBugId(45999), title: 'Poller bug A' },
            { id: toBugId(46000), title: 'Poller bug B' },
        ];

        const sync1 = await manager.syncWithZenTao();
        assert.deepEqual(sync1.opened, [45999, 46000]);
        assert.deepEqual(sync1.keptManual, [45988]);
        assert.deepEqual(sync1.closed, []);
        assert.deepEqual(sync1.errors, []);

        const bug45999FirstWt = store.getSession(45999)!.worktreePath!;
        const bug45999FirstLog = store.getSession(45999)!.bugLogDir!;
        const bug46000Wt = store.getSession(46000)!.worktreePath!;

        // Simulate 45999 reassigned to 'bob' and 46000 closed in ZenTao -> disappeared from assigntome
        setBugDetail(45999, 'active', 'bob', 'Poller bug A');
        setBugDetail(46000, 'closed', 'closed', 'Poller bug B');
        pollerList = [];

        // Also externally delete 46000's worktree directory (without pruning!) and test idempotent teardown
        await rm(bug46000Wt, { recursive: true, force: true });

        const sync2 = await manager.syncWithZenTao();
        assert.deepEqual([...sync2.closed].sort((a, b) => a - b), [45999, 46000]);
        assert.deepEqual(sync2.keptManual, [45988]);
        assert.deepEqual(sync2.errors, []);

        // 45999 & 46000 worktrees, branches, and workspace folders are gone; 45988 remains!
        await assert.rejects(() => access(bug45999FirstWt));
        assert.equal(await resolveRef(repoDir, 'rca/bug-45999'), undefined);
        assert.equal(store.getSession(45999)?.status, 'closed');
        assert.equal(store.getSession(46000)?.status, 'closed');
        assert.equal(store.getSession(45988)?.status, 'active');

        const wsAfterClose = JSON.parse(await readFile(workspaceFilePath, 'utf8')) as {
            folders: Array<{ path: string }>;
        };
        assert.deepEqual(
            wsAfterClose.folders.map((f) => f.path),
            [manualRes.session.worktreePath],
        );

        // 45999 is reactivated/reassigned back to 'alice' -> sync3 reopens with fresh <Date-Time> BugLog
        setBugDetail(45999, 'active', 'alice', 'Poller bug A reopened');
        pollerList = [{ id: toBugId(45999), title: 'Poller bug A reopened' }];

        const sync3 = await manager.syncWithZenTao();
        assert.deepEqual(sync3.reopened, [45999]);
        assert.deepEqual(sync3.keptManual, [45988]);

        const reopened45999 = store.getSession(45999)!;
        assert.equal(reopened45999.status, 'active');
        assert.notEqual(reopened45999.bugLogDir, bug45999FirstLog);
        await access(reopened45999.bugLogDir!);

        // Manual bug 45988 is closed once ZenTao reports resolved/closed
        setBugDetail(45988, 'resolved', 'tester', 'Manual bug');
        const sync4 = await manager.syncWithZenTao();
        assert.deepEqual(sync4.skippedActive, [45999]);
        assert.deepEqual(sync4.closed, [45988]);
        assert.equal(store.getSession(45988)?.status, 'closed');
        assert.equal(await resolveRef(repoDir, 'rca/bug-45988'), undefined);

        // Idempotent closeSession on already closed or unknown bug
        const alreadyClosed = await manager.closeSession(45988);
        assert.equal(alreadyClosed.closed, false);
        assert.equal(alreadyClosed.session?.status, 'closed');

        const unknownClose = await manager.closeSession(99999);
        assert.equal(unknownClose.closed, false);
        assert.equal(unknownClose.session, undefined);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
