import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import {
    AgentError,
    type AgentCapabilities,
    type InitializeResponse,
    type McpServer,
    type PromptResult,
} from '@bugrca/client';
import {
    addWorkspaceFolder,
    addWorktree,
    execGit,
    getCurrentBranch,
    getHeadCommit,
    getStatus,
    listWorktrees,
    resolveRef,
} from '@bugrca/client';
import {
    toBugActionId,
    toBugFileId,
    toBugId,
    type BugId,
    type DownloadFileResult,
    type ZenTaoBugDetailData,
    type ZenTaoBugListItem,
} from '@bugrca/client';
import {
    BugSessionStore,
    SessionError,
    SessionManager,
    linkBugLogToWorktree,
    prepareBugLogDirectory,
    type SessionAgentClient,
    type SessionAgentSession,
    type SessionZenTaoClient,
} from '@bugrca/client';
import {
    defaultFallbackPrompt,
    defaultInitialPrompt,
} from '@bugrca/client';

const execFileAsync = promisify(execFile);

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

test('prepareBugLogDirectory partitions media/log, prefers webPath, scrapes inline images, extracts archives, and writes clean bug.md', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-buglog-'));
    try {
        const fixtureDir = path.join(tmpRoot, 'fixture-tar');
        const logcatBatch1 = path.join(fixtureDir, 'android', 'logcat', '000001');
        const logcatBatch2 = path.join(fixtureDir, 'android', 'logcat', '000002');
        await mkdir(logcatBatch1, { recursive: true });
        await mkdir(logcatBatch2, { recursive: true });
        await writeFile(path.join(logcatBatch1, '19700101-000006.log'), 'boot1\n', 'utf8');
        await writeFile(path.join(logcatBatch2, '19700101-000006.log'), 'boot2\n', 'utf8');
        await writeFile(path.join(logcatBatch2, '20261113-151640.log'), 'tuner failed\n', 'utf8');

        const archiveFixturePath = path.join(tmpRoot, 'sample.tar.zst');
        await execFileAsync('tar', ['--zstd', '-cf', archiveFixturePath, '-C', fixtureDir, '.']);
        const archiveBytes = await readFile(archiveFixturePath);

        const downloadedUrls: string[] = [];
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async () => {
                throw new Error('not called');
            },
            downloadFile: async (url, destPath): Promise<DownloadFileResult> => {
                downloadedUrls.push(url);
                if (url.startsWith('/data/upload/')) {
                    await writeFile(destPath, archiveBytes);
                    return { path: destPath, bytesWritten: archiveBytes.length };
                }
                await writeFile(destPath, `content-for:${url}`, 'utf8');
                return { path: destPath, bytesWritten: url.length + 12 };
            },
        };

        const detail: ZenTaoBugDetailData = {
            bug: {
                id: toBugId(45988),
                title: 'Null pointer in CAN parser',
                status: 'active',
                subStatus: 'open again',
                projectName: 'JP360 ICA EX',
                severity: 3,
                pri: 2,
                type: 'codeerror',
                steps: '<p><span>Replay CAN log</span></p><p><img src="/api.php/v2/?m=file&f=read&t=png&fileID=1580224" alt="file-read-1580224.png" /></p>',
                openedBy: 'tester',
                assignedTo: 'dev',
                Bugreason: '<p><span>Part mismatch</span></p>',
                Bugcounterplan: '<p><a href="http://gerrit.local/276470">http://gerrit.local/276470</a></p>',
                files: {
                    '10': {
                        id: toBugFileId(10),
                        title: 'crash.log',
                        name: 'crash.log',
                        extension: 'log',
                        size: 128,
                        url: '/api.php/v2/?m=file&f=download&fileID=10',
                    },
                    '12': {
                        id: toBugFileId(12),
                        title: 'Tsplog20261113_151640.tar.zst',
                        name: 'Tsplog20261113_151640.tar.zst',
                        extension: 'zst',
                        size: archiveBytes.length,
                        webPath: '/data/upload/1/202611/12',
                        url: '/api.php/v2/?m=file&f=download&fileID=12',
                    },
                },
            },
            actions: [
                {
                    id: toBugActionId(1),
                    actor: 'tester',
                    action: 'resolved',
                    date: '2026-12-17 10:00:00',
                    extra: 'leakinfo',
                    comment: '<p><img onload="setImageSize(this,870)" src="/api.php/v2/?m=file&f=read&t=png&fileID=1580224" alt="file-read-1580224.png" /></p><p><span>Need matching log</span></p>',
                    history: [
                        {
                            field: 'status',
                            old: 'active',
                            oldValue: '激活',
                            new: 'resolved',
                            newValue: '已解决',
                        },
                    ],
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
                        '13': {
                            id: toBugFileId(13),
                            title: 'Tsplog20261113_151640.tar.zst',
                            name: 'Tsplog20261113_151640.tar.zst',
                            extension: 'zst',
                            size: archiveBytes.length,
                            webPath: '/data/upload/1/202611/13',
                            url: '/api.php/v2/?m=file&f=download&fileID=13',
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
        // Only bug.json, bug.md, log/, media/ exist at the date root
        assert.deepEqual((await readdir(first.bugLogDir)).sort(), [
            'bug.json',
            'bug.md',
            'log',
            'media',
        ]);
        // Inline image deduplicated across steps & action comment; webPath preferred for 12 & 13, url fallback for 10 & 11
        assert.deepEqual(downloadedUrls, [
            '/file-read-1580224.png',
            '/api.php/v2/?m=file&f=download&fileID=10',
            '/data/upload/1/202611/12',
            '/api.php/v2/?m=file&f=read&fileID=11',
            '/data/upload/1/202611/13',
        ]);
        assert.deepEqual((await readdir(first.mediaDir)).sort(), [
            '11-_.._unsafe_screen.png',
            'file-read-1580224.png',
        ]);
        assert.deepEqual((await readdir(first.logDir)).sort(), [
            '10-crash.log',
            '12-Tsplog20261113_151640.tar.zst',
            '13-Tsplog20261113_151640.tar.zst',
            'extracted',
        ]);
        assert.deepEqual((await readdir(first.extractedDir)).sort(), [
            '12-Tsplog20261113_151640',
            '13-Tsplog20261113_151640',
        ]);
        // Verify logcat tmp consolidation inside extracted archive preserves collision files
        const tmp12 = path.join(first.extractedDir, '12-Tsplog20261113_151640', 'android', 'logcat', 'tmp');
        assert.deepEqual((await readdir(tmp12)).sort(), [
            '19700101-000006-2.log',
            '19700101-000006.log',
            '20261113-151640.log',
        ]);

        const md = await readFile(first.summaryMarkdownPath, 'utf8');
        assert.match(md, /# Bug #45988: Null pointer in CAN parser/);
        assert.match(md, /- Project: JP360 ICA EX/);
        assert.match(md, /- Severity: 3/);
        assert.match(md, /!\[file-read-1580224\.png\]\(\.\/media\/file-read-1580224\.png\)/);
        assert.match(md, /### #1 \[2026-12-17 10:00:00\] tester - resolved \(leakinfo\)/);
        assert.match(md, /- status: `激活` -> `已解决`/);
        assert.match(md, /\.\/log\/extracted\/12-Tsplog20261113_151640\/android\/logcat\/tmp\//);
        assert.match(md, /grep/);
        assert.doesNotMatch(md, /<span>/);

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

test('prepareBugLogDirectory degrades gracefully on single-item download/extraction errors and propagates AbortSignal aborts', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-buglog-degrade-'));
    try {
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async () => {
                throw new Error('not called');
            },
            downloadFile: async (url, destPath) => {
                if (url === '/files/broken' || url === '/file-read-555.png') {
                    throw new Error(`network failure for ${url}`);
                }
                if (url === '/files/corrupt.tar.zst') {
                    await writeFile(destPath, 'not-a-valid-tar-zst', 'utf8');
                    return { path: destPath, bytesWritten: 19 };
                }
                await writeFile(destPath, 'ok', 'utf8');
                return { path: destPath, bytesWritten: 2 };
            },
        };

        const detail: ZenTaoBugDetailData = {
            bug: {
                id: toBugId(45988),
                title: 'Graceful failure test',
                status: 'active',
                steps: '<p><img src="/api.php/v2/?m=file&f=read&t=png&fileID=555" alt="file-read-555.png" /></p><p>Step text</p>',
                files: {
                    '99': {
                        id: toBugFileId(99),
                        title: 'broken.log',
                        name: 'broken.log',
                        extension: 'log',
                        size: 512,
                        url: '/files/broken',
                    },
                    '100': {
                        id: toBugFileId(100),
                        title: 'corrupt.tar.zst',
                        name: 'corrupt.tar.zst',
                        extension: 'zst',
                        size: 19,
                        url: '/files/corrupt.tar.zst',
                    },
                    '101': {
                        id: toBugFileId(101),
                        title: 'valid.log',
                        name: 'valid.log',
                        extension: 'log',
                        size: 2,
                        url: '/files/valid',
                    },
                },
            },
            actions: [],
        };

        const res = await prepareBugLogDirectory({
            worktreePath: tmpRoot,
            bugId: toBugId(45988),
            detail,
            zentao,
            now: new Date(2026, 11, 17, 15, 0, 0),
        });

        assert.equal(res.warnings.length, 3);
        assert.deepEqual(res.downloadedFiles.map((f) => path.basename(f)), [
            '100-corrupt.tar.zst',
            '101-valid.log',
        ]);
        await access(res.detailJsonPath);
        const md = await readFile(res.summaryMarkdownPath, 'utf8');
        assert.match(md, /## Warnings/);
        assert.match(md, /network failure for \/files\/broken/);
        assert.match(md, /network failure for \/file-read-555\.png/);
        assert.match(md, /Extraction warning:/);
        assert.match(md, /101-valid\.log/);

        // External AbortSignal still propagates immediately instead of degrading to a warning
        const abortController = new AbortController();
        const abortZentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async () => {
                throw new Error('not called');
            },
            downloadFile: async () => {
                abortController.abort();
                throw new Error('Request aborted');
            },
        };
        await assert.rejects(
            () =>
                prepareBugLogDirectory({
                    worktreePath: tmpRoot,
                    bugId: toBugId(45988),
                    detail,
                    zentao: abortZentao,
                    signal: abortController.signal,
                    now: new Date(2026, 11, 17, 15, 0, 1),
                }),
            /aborted/i,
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
                        product: 417,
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
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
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
                        const reportMatch = /Report output file: (.+)/.exec(promptText);
                        if (reportMatch?.[1]) {
                            await writeFile(
                                reportMatch[1].trim(),
                                `Initial RCA report for ${sessionId}`,
                                'utf8',
                            );
                        }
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

        // Worktree, BugLog symlink to main repo, and VS Code workspace entry (named by bugId) exist
        const wtPath = firstOpen.session.worktreePath!;
        await access(wtPath);
        const wtBugLogStat = await lstat(path.join(wtPath, 'BugLog'));
        assert.equal(wtBugLogStat.isSymbolicLink(), true);
        assert.equal(await realpath(path.join(wtPath, 'BugLog')), path.join(repoDir, 'BugLog'));
        assert.ok(firstOpen.session.bugLogDir!.startsWith(path.join(repoDir, 'BugLog')));
        await access(path.join(firstOpen.session.bugLogDir!, 'log', '7-frame.log'));
        await access(path.join(wtPath, 'BugLog', '45988', path.basename(firstOpen.session.bugLogDir!), 'log', '7-frame.log'));
        assert.match(executedPrompts[0]!.text, /Summary markdown: .*bug\.md/);
        assert.match(executedPrompts[0]!.text, /7-frame\.log/);
        const wsDoc = JSON.parse(await readFile(workspaceFilePath, 'utf8')) as {
            folders: Array<{ path: string; name?: string }>;
        };
        assert.equal(wsDoc.folders.length, 1);
        assert.equal(wsDoc.folders[0]?.path, wtPath);
        assert.equal(wsDoc.folders[0]?.name, 'Bug#45988: Crash when decoding frame');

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
        assert.doesNotMatch(executedPrompts[3]!.text, /NEVER use backticks|Card JSON 2\.0/);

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
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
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

        assert.throws(
            () =>
                new SessionManager({
                    repoPath: repoDir,
                    worktreeRootDir,
                    workspaceFilePath,
                    promptTimeoutMs: 0,
                    agent: { provider: 'opencode', timeoutMs: 30_000 },
                    zentao,
                    store,
                }),
            (err: unknown) => err instanceof SessionError && err.kind === 'validation',
        );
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
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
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

        // 45999 & 46000 worktrees, branches, and workspace folders are gone; 45999 BugLog is archived and 45988 remains active!
        await assert.rejects(() => access(bug45999FirstWt));
        const archived45999Log = path.join(
            repoDir,
            'BugLog',
            'archive',
            '45999',
            path.basename(bug45999FirstLog),
        );
        await access(path.join(archived45999Log, 'bug.md'));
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

        // 45999 is reactivated/reassigned back to 'alice' -> sync3 restores archived BugLog and creates a new <Date-Time> subdir
        setBugDetail(45999, 'active', 'alice', 'Poller bug A reopened');
        pollerList = [{ id: toBugId(45999), title: 'Poller bug A reopened' }];

        const sync3 = await manager.syncWithZenTao();
        assert.deepEqual(sync3.reopened, [45999]);
        assert.deepEqual(sync3.keptManual, [45988]);

        const reopened45999 = store.getSession(45999)!;
        assert.equal(reopened45999.status, 'active');
        assert.notEqual(reopened45999.bugLogDir, bug45999FirstLog);
        await access(reopened45999.bugLogDir!);
        await access(path.join(bug45999FirstLog, 'bug.md'));
        await assert.rejects(() => access(archived45999Log));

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

test('SessionManager handles skipIfZenTaoTerminal pre-check, forceOpenSession overrides, and promptSession on force', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-force-open-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const detailCalls = new Map<number, number>();
        const zentaoStatuses = new Map<number, 'active' | 'resolved' | 'closed'>([
            [59001, 'resolved'],
            [59002, 'closed'],
            [59003, 'active'],
        ]);

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => {
                detailCalls.set(bugId, (detailCalls.get(bugId) ?? 0) + 1);
                const status = zentaoStatuses.get(bugId) ?? 'closed';
                return {
                    bug: {
                        id: bugId,
                        title: `Bug ${bugId}`,
                        status,
                        steps: 'steps',
                        assignedTo: 'alice',
                        files: {},
                    },
                    actions: [],
                };
            },
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        let promptCount = 0;
        let releaseAnalyzing: (() => void) | undefined;
        let startedAnalyzing!: () => void;
        const analyzingStarted = new Promise<void>((resolve) => {
            startedAnalyzing = resolve;
        });

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: `acp-${promptCount + 1}`,
                    prompt: async (input) => {
                        promptCount += 1;
                        const text = typeof input === 'string' ? input : JSON.stringify(input);
                        if (text.includes('#59004')) {
                            startedAnalyzing();
                            await new Promise<void>((resolve) => {
                                releaseAnalyzing = resolve;
                            });
                        }
                        return makePromptResult(`acp-${promptCount}`, `Result ${promptCount}: ${text.slice(0, 20)}`);
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (input) => {
                        promptCount += 1;
                        return makePromptResult(sessionId, `Follow-up: ${String(input)}`);
                    },
                }),
                close: async () => undefined,
            }),
        });

        // 1. Terminal ZenTao bugs (resolved/closed) are skipped without DB or worktree creation
        const skipResolved = await manager.openSession(59001, {
            source: 'feishu',
            skipIfZenTaoTerminal: true,
        });
        assert.equal(skipResolved.action, 'skipped_terminal');
        assert.equal(store.getSession(59001), undefined);
        assert.equal(await resolveRef(repoDir, 'rca/bug-59001'), undefined);

        const skipClosed = await manager.openSession(59002, {
            source: 'feishu',
            skipIfZenTaoTerminal: true,
        });
        assert.equal(skipClosed.action, 'skipped_terminal');
        assert.equal(store.getSession(59002), undefined);

        // 2. Active ZenTao bug with skipIfZenTaoTerminal queries getBugDetail only once
        const openActive = await manager.openSession(59003, {
            source: 'feishu',
            skipIfZenTaoTerminal: true,
        });
        assert.equal(openActive.action, 'opened');
        assert.equal(openActive.session.status, 'active');
        assert.equal(detailCalls.get(59003), 1);

        const promptsBeforePromote = promptCount;
        // 3. forceOpenSession promotes active -> force in-place without re-running agent
        const promoted = await manager.forceOpenSession(59003, { source: 'feishu' });
        assert.equal(promoted.action, 'promoted');
        assert.equal(promoted.session.status, 'force');
        assert.equal(promoted.session.worktreePath, openActive.session.worktreePath);
        assert.equal(promptCount, promptsBeforePromote);

        // Idempotent second force call on already-force session
        const alreadyForced = await manager.forceOpenSession(59003, { source: 'feishu' });
        assert.equal(alreadyForced.action, 'reused');
        assert.equal(alreadyForced.session.status, 'force');

        // 4. promptSession works on force sessions and preserves force status
        const followUp = await manager.promptSession(59003, 'Investigate deeper');
        assert.equal(followUp.session.status, 'force');
        assert.match(followUp.promptResult.text, /Investigate deeper/);

        // 5. forceOpenSession opens cold terminal ZenTao bug (59002 is 'closed') directly into force
        const forcedCold = await manager.forceOpenSession(59002, { source: 'feishu' });
        assert.equal(forcedCold.action, 'opened');
        assert.equal(forcedCold.session.status, 'force');
        await access(forcedCold.session.worktreePath!);

        // 6. forceOpenSession rejects immediately while another openSession is analyzing
        zentaoStatuses.set(59004, 'active');
        const analyzingPromise = manager.openSession(59004, { source: 'feishu' });
        await analyzingStarted;

        await assert.rejects(
            () => manager.forceOpenSession(59004, { source: 'feishu' }),
            (err: unknown) => err instanceof SessionError && err.kind === 'state',
        );

        releaseAnalyzing?.();
        await analyzingPromise;
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager.forceCloseSession aborts in-flight work and syncWithZenTao exempts force and force_closed', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-force-close-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const bugStatuses = new Map<number, 'active' | 'resolved' | 'closed'>([
            [59101, 'active'],
            [59102, 'active'],
            [59103, 'active'],
        ]);
        let pollerList: ZenTaoBugListItem[] = [];

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => pollerList,
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `Bug ${bugId}`,
                    status: bugStatuses.get(bugId) ?? 'active',
                    steps: 'steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        let startedPrompt59101!: () => void;
        const prompt59101Started = new Promise<void>((resolve) => {
            startedPrompt59101 = resolve;
        });

        let startedPrompt59102!: () => void;
        const prompt59102Started = new Promise<void>((resolve) => {
            startedPrompt59102 = resolve;
        });

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-new',
                    prompt: async (input, opts) => {
                        const text = typeof input === 'string' ? input : JSON.stringify(input);
                        if (text.includes('#59101')) {
                            startedPrompt59101();
                            await new Promise<void>((_resolve, reject) => {
                                opts?.signal?.addEventListener(
                                    'abort',
                                    () => reject(new Error('prompt aborted')),
                                    { once: true },
                                );
                            });
                        }
                        return makePromptResult('acp-new', `Done: ${text.slice(0, 20)}`);
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (_input, opts) => {
                        startedPrompt59102();
                        await new Promise<void>((_resolve, reject) => {
                            opts?.signal?.addEventListener(
                                'abort',
                                () => reject(new Error('follow-up aborted')),
                                { once: true },
                            );
                        });
                        return makePromptResult(sessionId, 'unreachable');
                    },
                }),
                close: async () => undefined,
            }),
        });

        // 1. Interrupt in-flight initial analyzing via forceCloseSession -> force_closed + clean teardown
        const open59101 = manager.openSession(59101, { source: 'feishu' });
        const open59101Rejection = assert.rejects(
            () => open59101,
            (err: unknown) => err instanceof SessionError && err.kind === 'aborted',
        );
        await prompt59101Started;

        const close59101 = await manager.forceCloseSession(59101);
        assert.equal(close59101.closed, true);
        assert.equal(close59101.abortedInFlight, true);
        assert.equal(close59101.session?.status, 'force_closed');
        await open59101Rejection;
        assert.equal(await resolveRef(repoDir, 'rca/bug-59101'), undefined);

        // 2. Interrupt in-flight promptSession via forceCloseSession
        await manager.openSession(59102, { source: 'poller', trackAssigntome: true });
        const prompt59102 = manager.promptSession(59102, 'Long turn');
        const prompt59102Rejection = assert.rejects(
            () => prompt59102,
            (err: unknown) => err instanceof SessionError && err.kind === 'aborted',
        );
        await prompt59102Started;

        const close59102 = await manager.forceCloseSession(59102);
        assert.equal(close59102.closed, true);
        assert.equal(close59102.abortedInFlight, true);
        assert.equal(close59102.session?.status, 'force_closed');
        await prompt59102Rejection;

        // 3. Stale analyzing row (no in-memory controller) recovers cleanly via forceCloseSession
        store.claimForOpen({
            bugId: 59990,
            title: 'Stale analyzing bug',
            triggerSource: 'feishu',
            trackAssigntome: false,
            provider: 'opencode',
            branchName: 'rca/bug-59990',
            worktreePath: path.join(worktreeRootDir, 'bug-59990'),
        });
        const closeStale = await manager.forceCloseSession(59990);
        assert.equal(closeStale.closed, true);
        assert.equal(closeStale.session?.status, 'force_closed');

        // 4. Unknown bug returns closed=false without DB write
        const closeMissing = await manager.forceCloseSession(59999);
        assert.equal(closeMissing.closed, false);
        assert.equal(store.getSession(59999), undefined);

        // 5. syncWithZenTao skips force_closed (even in assigntome) and never closes force (even if closed in ZenTao)
        await manager.forceOpenSession(59103, { source: 'feishu' });
        bugStatuses.set(59103, 'closed');
        pollerList = [
            { id: toBugId(59101), title: 'Bug 59101' },
            { id: toBugId(59102), title: 'Bug 59102' },
            { id: toBugId(59103), title: 'Bug 59103' },
        ];

        const syncRes = await manager.syncWithZenTao();
        assert.deepEqual(syncRes.opened, []);
        assert.deepEqual(syncRes.reopened, []);
        assert.deepEqual(syncRes.closed, []);
        assert.deepEqual(syncRes.skippedActive, [59103]);
        assert.equal(store.getSession(59101)?.status, 'force_closed');
        assert.equal(store.getSession(59102)?.status, 'force_closed');
        assert.equal(store.getSession(59103)?.status, 'force');
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager.openSession surfaces consolidated logcat/tmp directories in initial agent prompt', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-prompt-logcat-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const fixtureSrc = path.join(tmpRoot, 'tar-src');
        await mkdir(path.join(fixtureSrc, 'android', 'logcat', '000001'), { recursive: true });
        await writeFile(
            path.join(fixtureSrc, 'android', 'logcat', '000001', '20261113-151640.log'),
            'openTuner failed\n',
            'utf8',
        );
        const tarPath = path.join(tmpRoot, 'sample.tar.zst');
        await execFileAsync('tar', ['--zstd', '-cf', tarPath, '-C', fixtureSrc, '.']);
        const tarBytes = await readFile(tarPath);

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    product: 390,
                    title: 'Radio openTuner failed',
                    status: 'active',
                    steps: '<p>Start radio</p>',
                    assignedTo: 'yangxinxin',
                    files: {
                        '1580412': {
                            id: toBugFileId(1580412),
                            title: 'Tsplog.tar.zst',
                            name: 'Tsplog.tar.zst',
                            extension: 'zst',
                            size: tarBytes.length,
                            webPath: '/data/upload/1/202611/1580412',
                            url: '/api.php/v2/?m=file&f=download&fileID=1580412',
                        },
                    },
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => {
                await writeFile(destPath, tarBytes);
                return { path: destPath, bytesWritten: tarBytes.length };
            },
        };

        let capturedPrompt = '';
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-logcat-1',
                    prompt: async (input) => {
                        capturedPrompt = typeof input === 'string' ? input : JSON.stringify(input);
                        return makePromptResult('acp-logcat-1', 'Analyzed');
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => undefined,
            }),
        });

        const opened = await manager.openSession(453560, { source: 'manual' });
        assert.equal(opened.action, 'opened');
        assert.match(capturedPrompt, /Consolidated logcat tmp directories:/);
        assert.match(capturedPrompt, /android\/logcat\/tmp/);
        assert.match(capturedPrompt, /20261113-151640 ~ 20261113-151640/);
        const wsDoc = JSON.parse(await readFile(workspaceFilePath, 'utf8')) as {
            folders: Array<{ name?: string; path: string }>;
        };
        assert.equal(wsDoc.folders[0]?.name, 'Bug#453560: Radio openTuner failed');
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('linkBugLogToWorktree links main BugLog safely, is idempotent, rejects real collisions, and preserves logs after worktree deletion', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-link-buglog-'));
    try {
        const mainRepo = path.join(tmpRoot, 'main');
        const worktree = path.join(tmpRoot, 'wt-1');
        await mkdir(mainRepo, { recursive: true });
        await mkdir(worktree, { recursive: true });

        const first = await linkBugLogToWorktree(mainRepo, worktree);
        assert.equal(first.created, true);
        assert.equal(first.mainBugLogDir, await realpath(path.join(mainRepo, 'BugLog')));
        assert.equal((await lstat(first.worktreeBugLogPath)).isSymbolicLink(), true);

        // Idempotent when already linked to same main BugLog
        const second = await linkBugLogToWorktree(mainRepo, worktree);
        assert.equal(second.created, false);

        // Write a log via worktree symlink and delete worktree; main BugLog survives
        await mkdir(path.join(worktree, 'BugLog', '12345'), { recursive: true });
        await writeFile(path.join(worktree, 'BugLog', '12345', 'bug.md'), '# Bug #12345\n', 'utf8');
        await rm(worktree, { recursive: true, force: true });
        assert.equal(
            await readFile(path.join(mainRepo, 'BugLog', '12345', 'bug.md'), 'utf8'),
            '# Bug #12345\n',
        );

        // Stale symlink pointing elsewhere is replaced cleanly
        const staleWt = path.join(tmpRoot, 'wt-stale');
        const otherTarget = path.join(tmpRoot, 'other');
        await mkdir(staleWt, { recursive: true });
        await mkdir(otherTarget, { recursive: true });
        await symlink(otherTarget, path.join(staleWt, 'BugLog'), 'dir');
        const replaced = await linkBugLogToWorktree(mainRepo, staleWt);
        assert.equal(replaced.created, true);
        assert.equal(await realpath(replaced.worktreeBugLogPath), first.mainBugLogDir);

        // Non-symlink directory already existing in worktree throws safely without overwriting
        const conflictWt = path.join(tmpRoot, 'wt-conflict');
        await mkdir(path.join(conflictWt, 'BugLog'), { recursive: true });
        await assert.rejects(() => linkBugLogToWorktree(mainRepo, conflictWt), /non-symlink/i);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager forwards configured mcpServers to newSession, loadSession, and newSession fallback', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-mcp-servers-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');
        const mcpServers: readonly McpServer[] = [
            {
                type: 'http',
                name: 'zentao',
                url: 'http://127.0.0.1:9090/zentao/mcp',
                headers: [],
            },
        ];

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    product: 1,
                    title: 'MCP forwarding check',
                    status: 'active',
                    steps: '<p>Check</p>',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async () => {
                throw new Error('no downloads expected');
            },
        };

        const seenNewSessionMcp: Array<readonly McpServer[] | undefined> = [];
        const seenLoadSessionMcp: Array<readonly McpServer[] | undefined> = [];
        let failLoadSession = false;

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            mcpServers,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async (options) => {
                    seenNewSessionMcp.push(options?.mcpServers);
                    return {
                        sessionId: `acp-mcp-${seenNewSessionMcp.length}`,
                        prompt: async () => makePromptResult(`acp-mcp-${seenNewSessionMcp.length}`, 'ok'),
                    };
                },
                loadSession: async (options) => {
                    seenLoadSessionMcp.push(options.mcpServers);
                    if (failLoadSession) {
                        throw new Error('session expired');
                    }
                    return {
                        sessionId: options.sessionId,
                        prompt: async () => makePromptResult(options.sessionId, 'resumed'),
                    };
                },
                close: async () => undefined,
            }),
        });

        await manager.openSession(460001, { source: 'manual' });
        await manager.promptSession(460001, 'follow up 1');
        failLoadSession = true;
        await manager.promptSession(460001, 'follow up 2');

        assert.equal(seenNewSessionMcp.length, 2);
        assert.deepEqual(seenNewSessionMcp[0], mcpServers);
        assert.deepEqual(seenNewSessionMcp[1], mcpServers);
        assert.equal(seenLoadSessionMcp.length, 2);
        assert.deepEqual(seenLoadSessionMcp[0], mcpServers);
        assert.deepEqual(seenLoadSessionMcp[1], mcpServers);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager.syncWithZenTao runs concurrent bug analysis up to configured concurrency without Git races', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-sync-concurrency-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');
        const assignedBugIds = [461001, 461002, 461003, 461004].map((id) => toBugId(id));

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () =>
                assignedBugIds.map((id) => ({
                    id,
                    title: `Concurrent Bug ${id}`,
                    status: 'active',
                })),
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    product: 1,
                    title: `Concurrent Bug ${bugId}`,
                    status: 'active',
                    steps: '<p>Repro</p>',
                    assignedTo: 'yangxinxin',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async () => {
                throw new Error('no downloads expected');
            },
        };

        let inFlightPrompts = 0;
        let maxInFlightPrompts = 0;
        let seenPrompts = 0;
        let releaseFirstPair: (() => void) | undefined;
        let firstPairTimer: ReturnType<typeof setTimeout> | undefined;
        const waitFirstPair = (): Promise<void> =>
            new Promise<void>((resolve) => {
                releaseFirstPair = () => {
                    if (firstPairTimer !== undefined) {
                        clearTimeout(firstPairTimer);
                        firstPairTimer = undefined;
                    }
                    resolve();
                };
                if (inFlightPrompts >= 2) {
                    releaseFirstPair();
                    return;
                }
                firstPairTimer = setTimeout(resolve, 1500);
            });

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (cwd): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: `acp-${path.basename(cwd)}`,
                    prompt: async () => {
                        seenPrompts += 1;
                        const promptNum = seenPrompts;
                        inFlightPrompts += 1;
                        if (inFlightPrompts > maxInFlightPrompts) {
                            maxInFlightPrompts = inFlightPrompts;
                        }
                        if (inFlightPrompts >= 2) {
                            releaseFirstPair?.();
                        }
                        try {
                            if (promptNum === 1) {
                                await waitFirstPair();
                            } else {
                                await new Promise((resolve) => setTimeout(resolve, 10));
                            }
                            return makePromptResult(`acp-${path.basename(cwd)}`, 'Analyzed');
                        } finally {
                            inFlightPrompts -= 1;
                        }
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => undefined,
            }),
        });

        await assert.rejects(
            () => manager.syncWithZenTao({ concurrency: 0 }),
            /positive integer/,
        );
        await assert.rejects(
            () => manager.syncWithZenTao({ concurrency: 1.5 }),
            /positive integer/,
        );

        const res = await manager.syncWithZenTao({ concurrency: 2 });
        assert.equal(maxInFlightPrompts, 2);
        assert.deepEqual(res.opened, assignedBugIds);
        assert.deepEqual(res.errors, []);

        for (const id of assignedBugIds) {
            assert.equal(store.getSession(id)?.status, 'active');
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('report.md and summary record initial/cold-force/interrupted-resume analyses only, never follow-up Q&A', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-report-policy-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const bugStatuses = new Map<number, string>([
            [59101, 'active'],
            [59102, 'closed'],
            [59103, 'active'],
        ]);

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [{ id: toBugId(59101), title: 'Poller Bug' }],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `Bug ${bugId}`,
                    status: bugStatuses.get(bugId) ?? 'active',
                    steps: 'Steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath): Promise<DownloadFileResult> => ({
                path: destPath,
                bytesWritten: 0,
            }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: () => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-report-init',
                    prompt: async (input) => {
                        const text = String(input);
                        const reportMatch = /Report output file: (.+)/.exec(text);
                        const reportPath = reportMatch?.[1]?.trim();
                        if (text.includes('#59103')) {
                            if (reportPath) {
                                await writeFile(reportPath, '## 结论摘要\n中断前的半截结论。', 'utf8');
                            }
                            return {
                                sessionId: 'acp-report-init',
                                stopReason: 'cancelled',
                                text: '## 结论摘要\n中断前的半截结论。',
                                thoughts: '',
                                updates: [],
                                response: { stopReason: 'cancelled' },
                            };
                        }
                        if (text.includes('#59102')) {
                            if (reportPath) {
                                await writeFile(reportPath, '## 结论摘要\n冷启动 force 首轮报告。', 'utf8');
                            }
                            return makePromptResult('acp-report-init', '已写入冷启动报告。');
                        }
                        if (text.includes('#59104')) {
                            // Missing logs: agent asks user to download without writing report.md
                            return makePromptResult('acp-report-init', '日志目录为空，请先从钉钉下载日志。');
                        }
                        if (reportPath) {
                            await writeFile(reportPath, '## 结论摘要\nPoller 首轮根因报告。', 'utf8');
                        }
                        return makePromptResult('acp-report-init', '已写入 Poller 报告。');
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (input) => {
                        const text = String(input);
                        if (text.includes('CONTINUE_REPORT')) {
                            const dir = store.getSession(59103)?.bugLogDir;
                            if (dir) {
                                await writeFile(
                                    path.join(dir, 'report.md'),
                                    '## 结论摘要\n续跑补全后的完整根因报告。',
                                    'utf8',
                                );
                            }
                            return makePromptResult(sessionId, '已补全报告。');
                        }
                        if (text.includes('LOGS_READY')) {
                            const dir = store.getSession(59104)?.bugLogDir;
                            if (dir) {
                                await writeFile(
                                    path.join(dir, 'report.md'),
                                    '## 结论摘要\n补齐日志后的正式根因报告。',
                                    'utf8',
                                );
                            }
                            return makePromptResult(sessionId, '分析完成，已写入 report.md。');
                        }
                        if (text.includes('REVISE_REPORT')) {
                            const dir = store.getSession(59104)?.bugLogDir;
                            if (dir) {
                                await writeFile(
                                    path.join(dir, 'report.md'),
                                    '## 结论摘要\n讨论后修订版根因报告。',
                                    'utf8',
                                );
                            }
                            return makePromptResult(sessionId, '已根据讨论更新 report.md。');
                        }
                        return makePromptResult(sessionId, '追问回答：只是定位到一个变量。');
                    },
                }),
                close: async () => undefined,
            }),
        });

        // 1. Poller initial open reads agent-authored report.md and sets initialStopReason=end_turn
        await manager.syncWithZenTao();
        const pollerSession = store.getSession(59101);
        assert.ok(pollerSession?.bugLogDir);
        assert.equal(pollerSession.initialStopReason, 'end_turn');
        assert.equal(pollerSession.summary, '## 结论摘要\nPoller 首轮根因报告。');
        const pollerReportBefore = await readFile(path.join(pollerSession.bugLogDir, 'report.md'), 'utf8');
        assert.match(pollerReportBefore, /Poller 首轮根因报告/);

        // Follow-up Q&A leaving report.md untouched preserves report.md and summary
        const qaTurn = await manager.promptSession(59101, '这个变量在哪里？');
        assert.equal(qaTurn.reportChange, 'unchanged');
        const pollerReportAfter = await readFile(path.join(pollerSession.bugLogDir, 'report.md'), 'utf8');
        assert.equal(pollerReportAfter, pollerReportBefore);
        assert.equal(store.getSession(59101)?.summary, '## 结论摘要\nPoller 首轮根因报告。');

        // 2. Cold force open reads agent-authored report.md; follow-up leaves it untouched
        const forcedCold = await manager.forceOpenSession(59102, { source: 'feishu' });
        assert.equal(forcedCold.action, 'opened');
        assert.equal(forcedCold.reportChange, 'created');
        assert.ok(forcedCold.session.bugLogDir);
        const forceReportBefore = await readFile(
            path.join(forcedCold.session.bugLogDir, 'report.md'),
            'utf8',
        );
        assert.match(forceReportBefore, /冷启动 force 首轮报告/);
        await manager.promptSession(59102, '追问一条问题');
        assert.equal(
            await readFile(path.join(forcedCold.session.bugLogDir, 'report.md'), 'utf8'),
            forceReportBefore,
        );
        assert.equal(store.getSession(59102)?.summary, '## 结论摘要\n冷启动 force 首轮报告。');

        // 3. Interrupted open -> resume_analysis updates report.md & syncs summary/initialStopReason
        const interrupted = await manager.openSession(59103, { source: 'feishu' });
        assert.equal(interrupted.action, 'opened');
        assert.ok(interrupted.session.bugLogDir);
        assert.equal(interrupted.session.initialStopReason, 'cancelled');

        const resumed = await manager.promptSession(59103, 'CONTINUE_REPORT', {
            mode: 'resume_analysis',
        });
        assert.equal(resumed.reportChange, 'updated');
        assert.equal(resumed.reportMarkdown, '## 结论摘要\n续跑补全后的完整根因报告。');
        const completedReport = await readFile(
            path.join(interrupted.session.bugLogDir, 'report.md'),
            'utf8',
        );
        assert.match(completedReport, /续跑补全后的完整根因报告/);
        assert.doesNotMatch(completedReport, /中断前的半截结论/);
        assert.equal(store.getSession(59103)?.initialStopReason, 'end_turn');
        assert.equal(store.getSession(59103)?.summary, '## 结论摘要\n续跑补全后的完整根因报告。');

        // 4. Missing logs on turn 1 -> NO fake report.md; follow-up creates report.md -> 'created';
        // subsequent follow-up revises report.md -> 'updated' with silent summary sync
        const missingLogs = await manager.openSession(59104, { source: 'feishu' });
        assert.equal(missingLogs.action, 'opened');
        assert.equal(missingLogs.reportChange, 'unchanged');
        assert.equal(missingLogs.reportMarkdown, undefined);
        assert.equal(missingLogs.session.summary, undefined);
        await assert.rejects(() => access(path.join(missingLogs.session.bugLogDir!, 'report.md')));

        const afterLogs = await manager.promptSession(59104, 'LOGS_READY');
        assert.equal(afterLogs.reportChange, 'created');
        assert.equal(afterLogs.reportMarkdown, '## 结论摘要\n补齐日志后的正式根因报告。');
        assert.equal(store.getSession(59104)?.summary, '## 结论摘要\n补齐日志后的正式根因报告。');

        const revised = await manager.promptSession(59104, 'REVISE_REPORT');
        assert.equal(revised.reportChange, 'updated');
        assert.equal(revised.reportMarkdown, '## 结论摘要\n讨论后修订版根因报告。');
        assert.equal(store.getSession(59104)?.summary, '## 结论摘要\n讨论后修订版根因报告。');
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('defaultInitialPrompt and defaultFallbackPrompt emit factual context without hardcoded domain templates', () => {
    const sampleInitialPrompt = defaultInitialPrompt({
        bugId: toBugId(90001),
        detail: {
            bug: {
                id: toBugId(90001),
                title: 'Sample bug',
                status: 'active',
                steps: '<p>step</p>',
                openedBuild: 'trunk',
                files: {},
            },
            actions: [],
        },
        worktreePath: '/tmp/wt-90001',
        bugLogDir: '/tmp/BugLog/90001/20261218-000000',
        downloadedFiles: [],
    });
    const sampleFallbackPrompt = defaultFallbackPrompt({
        session: {
            bugId: toBugId(90001),
            title: 'Sample bug',
            status: 'active',
            triggerSource: 'feishu',
            trackAssigntome: false,
            provider: 'opencode',
            bugLogDir: '/tmp/BugLog/90001/20261218-000000',
            summary: '旧总结。',
            createdAt: '2026-12-18T00:00:00.000Z',
            updatedAt: '2026-12-18T00:00:00.000Z',
        },
        userPrompt: '为什么超时？',
    });

    assert.match(sampleInitialPrompt, /Bug #90001: Sample bug/);
    assert.match(sampleInitialPrompt, /\/tmp\/BugLog\/90001\/20261218-000000\/bug\.md/);
    assert.doesNotMatch(sampleInitialPrompt, /si46922|结论摘要|Card JSON 2\.0/);
    assert.match(sampleFallbackPrompt, /Previous analysis summary:\n旧总结。/);
    assert.match(sampleFallbackPrompt, /User follow-up:\n为什么超时？/);
    assert.doesNotMatch(sampleFallbackPrompt, /Card JSON 2\.0/);
});

test('SessionManager targeted git fetch respects cooldown and degrades gracefully with warn on fetch failure', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-sess-fetch-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const bareOrigin = path.join(tmpRoot, 'origin.git');
        await mkdir(bareOrigin, { recursive: true });
        await execGit(['init', '--bare', '-b', 'main'], { cwd: bareOrigin });

        const seeder = await initTempRepo(tmpRoot);
        await execGit(['remote', 'add', 'origin', bareOrigin], { cwd: seeder });
        await execGit(['push', '-u', 'origin', 'main'], { cwd: seeder });

        const repoDir = path.join(tmpRoot, 'foreground');
        await execGit(['clone', bareOrigin, repoDir], { cwd: tmpRoot });

        // Push new commit upstream without manually fetching foreground
        await writeFile(path.join(seeder, 'upstream.txt'), 'remote-update-2\n', 'utf8');
        await execGit(['add', 'upstream.txt'], { cwd: seeder });
        await execGit(['commit', '-m', 'upstream v2'], { cwd: seeder });
        await execGit(['push', 'origin', 'main'], { cwd: seeder });
        const v2Sha = await getHeadCommit(seeder);

        let nowMs = 1_000_000;
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `Remote fetch bug ${bugId}`,
                    status: 'active',
                    steps: 'repro',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir: path.join(tmpRoot, 'worktrees'),
            workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
            startPoint: 'origin/main',
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            now: () => new Date(nowMs),
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-fetch-1',
                    prompt: async () => makePromptResult('acp-fetch-1', '## 结论摘要\n完成。'),
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => undefined,
            }),
        });

        // 1. First openSession fetches upstream v2Sha before branching
        const res1 = await manager.openSession(71001);
        assert.equal(await getHeadCommit(res1.session.worktreePath!), v2Sha);

        // 2. Upstream moves to v3 within 30s cooldown -> second openSession skips fetch (uses v2Sha)
        await writeFile(path.join(seeder, 'upstream.txt'), 'remote-update-3\n', 'utf8');
        await execGit(['add', 'upstream.txt'], { cwd: seeder });
        await execGit(['commit', '-m', 'upstream v3'], { cwd: seeder });
        await execGit(['push', 'origin', 'main'], { cwd: seeder });
        const v3Sha = await getHeadCommit(seeder);

        nowMs += 5_000;
        const res2 = await manager.openSession(71002);
        assert.equal(await getHeadCommit(res2.session.worktreePath!), v2Sha);

        // 3. Past 30s cooldown -> fetches v3Sha
        nowMs += 35_000;
        const res3 = await manager.openSession(71003);
        assert.equal(await getHeadCommit(res3.session.worktreePath!), v3Sha);

        // 4. Remote deleted (fetch fails) -> warns and proceeds cleanly with local origin/main
        await rm(bareOrigin, { recursive: true, force: true });
        nowMs += 35_000;
        const res4 = await manager.openSession(71004);
        assert.equal(await getHeadCommit(res4.session.worktreePath!), v3Sha);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager BugLog Scheme A archives on close, restores on reopen, redownloads attachments concurrently, and injects prior report summary + delta actions', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-buglog-scheme-a-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        let tick = 0;
        let round = 1;
        let inFlightDownloads = 0;
        let maxConcurrentDownloads = 0;
        let downloadCount = 0;
        const seenPrompts: string[] = [];

        const makeFileEntry = (id: number, name: string) => ({
            id: toBugFileId(id),
            title: name,
            extension: 'log',
            size: 16,
            url: `/file-read-${id}.log`,
            name,
        });

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: round === 1 ? 'Scheme A Bug' : 'Scheme A Bug Reopened',
                    status: 'active',
                    steps: '<p>Step</p>',
                    assignedTo: 'alice',
                    files: {
                        f1: makeFileEntry(1, 'app1.log'),
                        f2: makeFileEntry(2, 'app2.log'),
                        f3: makeFileEntry(3, 'app3.log'),
                        f4: makeFileEntry(4, 'app4.log'),
                    },
                },
                actions:
                    round === 1
                        ? [
                              {
                                  id: toBugActionId(101),
                                  date: '2026-12-17 10:00:00',
                                  actor: 'tester',
                                  action: 'opened',
                                  comment: '<p>Initial failure</p>',
                                  history: [],
                                  files: {},
                              },
                          ]
                        : [
                              {
                                  id: toBugActionId(101),
                                  date: '2026-12-17 10:00:00',
                                  actor: 'tester',
                                  action: 'opened',
                                  comment: '<p>Initial failure</p>',
                                  history: [],
                                  files: {},
                              },
                              {
                                  id: toBugActionId(205),
                                  date: '2026-12-18 09:30:00',
                                  actor: 'qa',
                                  action: 'activated',
                                  comment: '<p>Issue reproduced after reboot</p>',
                                  history: [],
                                  files: {},
                              },
                          ],
            }),
            downloadFile: async (url, destPath) => {
                inFlightDownloads += 1;
                downloadCount += 1;
                if (inFlightDownloads > maxConcurrentDownloads) {
                    maxConcurrentDownloads = inFlightDownloads;
                }
                try {
                    await new Promise((resolve) => setTimeout(resolve, 15));
                    await mkdir(path.dirname(destPath), { recursive: true });
                    await writeFile(destPath, `round=${round} url=${url}\n`, 'utf8');
                    return { path: destPath, bytesWritten: 20 };
                } finally {
                    inFlightDownloads -= 1;
                }
            },
        };

        let acpSeq = 0;
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir: path.join(tmpRoot, 'worktrees'),
            workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            now: () => new Date(Date.UTC(2026, 11, 18, 10, 0, tick++ * 10)),
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => {
                    const sid = `acp-sa-${++acpSeq}`;
                    return {
                        sessionId: sid,
                        prompt: async (input) => {
                            const promptText = String(input);
                            seenPrompts.push(promptText);
                            const reportBody =
                                round === 1
                                    ? '## 结论摘要\n首轮原因：SPI 初始化超时。\n\n## 关键证据\n- 首轮日志记录'
                                    : '## 结论摘要\n二轮复现原因：重启恢复状态机遗漏复位。';
                            const reportMatch = /Report output file: (.+)/.exec(promptText);
                            if (reportMatch?.[1]) {
                                await writeFile(reportMatch[1].trim(), reportBody, 'utf8');
                            }
                            return makePromptResult(sid, reportBody);
                        },
                    };
                },
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => undefined,
            }),
        });

        // 1. Round 1 open -> bounded concurrency downloads (2..3) & report.md created
        const open1 = await manager.openSession(72001);
        const dir1 = open1.session.bugLogDir!;
        const dir1Name = path.basename(dir1);
        assert.equal(downloadCount, 4);
        assert.ok(maxConcurrentDownloads >= 2 && maxConcurrentDownloads <= 3);
        await access(path.join(dir1, 'report.md'));

        // 2. Close moves BugLog/72001 -> BugLog/archive/72001
        await manager.closeSession(72001, { zentaoStatus: 'closed' });
        await assert.rejects(() => access(path.join(repoDir, 'BugLog', '72001')));
        await access(path.join(repoDir, 'BugLog', 'archive', '72001', dir1Name, 'report.md'));

        // 3. Round 2 reopen restores archive/72001, preserves dir1, creates dir2, re-downloads all 4 files,
        // keeps bug.md a pure ZenTao snapshot, and passes prior paths + new action #205 in initial prompt
        round = 2;
        downloadCount = 0;
        const open2 = await manager.openSession(72001);
        const dir2 = open2.session.bugLogDir!;
        const dir2Name = path.basename(dir2);
        assert.notEqual(dir2Name, dir1Name);
        assert.equal(downloadCount, 4);
        await assert.rejects(() => access(path.join(repoDir, 'BugLog', 'archive', '72001')));
        await access(path.join(repoDir, 'BugLog', '72001', dir1Name, 'report.md'));
        await access(path.join(repoDir, 'BugLog', '72001', dir2Name, 'log', '1-app1.log'));

        const round2BugMd = await readFile(path.join(dir2, 'bug.md'), 'utf8');
        assert.doesNotMatch(round2BugMd, /## Prior Session History/);
        assert.doesNotMatch(round2BugMd, /### Previous Report Summary/);
        assert.doesNotMatch(round2BugMd, /首轮原因：SPI 初始化超时。/);
        // Every ZenTao action appears exactly once in bug.md
        assert.equal((round2BugMd.match(/### #101 /g) ?? []).length, 1);
        assert.equal((round2BugMd.match(/### #205 /g) ?? []).length, 1);

        const round2Prompt = seenPrompts[1] ?? '';
        assert.match(round2Prompt, /Prior analysis context/);
        assert.match(round2Prompt, new RegExp(`Previous BugLog directory: .*${dir1Name}`));
        assert.match(round2Prompt, new RegExp(`Previous report file: .*${dir1Name}/report\\.md`));
        assert.doesNotMatch(round2Prompt, /Previous report summary:/);
        assert.doesNotMatch(round2Prompt, /首轮原因：SPI 初始化超时。/);
        assert.match(round2Prompt, /New actions since prior analysis \(action\.id > 101\):/);
        assert.match(round2Prompt, /#205 .*Issue reproduced after reboot/);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager.recoverInterruptedSessions cleans dangling analyzing worktrees/branches and transitions to failed', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-recover-analyzing-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugs.code-workspace');
        const orphanWtPath = path.join(worktreeRootDir, 'bug-73001');
        const orphanBranch = 'rca/bug-73001';

        await mkdir(worktreeRootDir, { recursive: true });
        await addWorktree(repoDir, { path: orphanWtPath, branch: orphanBranch, branchMode: 'reset' });
        await addWorkspaceFolder(workspaceFilePath, { path: orphanWtPath, name: 'Bug#73001' });

        store.claimForOpen({
            bugId: 73001,
            title: 'Crashed mid-analysis bug',
            triggerSource: 'feishu',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: orphanBranch,
            worktreePath: orphanWtPath,
        });
        assert.equal(store.getSession(73001)?.status, 'analyzing');

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao: {
                getAllBugs: async () => [],
                getBugDetail: async (bugId) => ({
                    bug: { id: bugId, title: 'Crashed mid-analysis bug', status: 'active', steps: 'repro', files: {} },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            },
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-rec-1',
                    prompt: async () => makePromptResult('acp-rec-1', '## 结论摘要\n重启恢复完成。'),
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => undefined,
            }),
        });

        const recovered = await manager.recoverInterruptedSessions();
        assert.equal(recovered.length, 1);
        assert.equal(recovered[0]?.bugId, 73001);
        assert.equal(recovered[0]?.status, 'failed');
        await assert.rejects(() => access(orphanWtPath));
        assert.equal(await resolveRef(repoDir, orphanBranch), undefined);

        const wsDoc = JSON.parse(await readFile(workspaceFilePath, 'utf8')) as { folders: unknown[] };
        assert.deepEqual(wsDoc.folders, []);

        // Recovered bug can now be re-opened cleanly
        const reopened = await manager.openSession(73001);
        assert.equal(reopened.action, 'reopened');
        assert.equal(reopened.session.status, 'active');
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('SessionManager enforces allowedProductIds before claim/worktree across both openSession and forceOpenSession', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-product-scope-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugs.code-workspace');

        const detailCalls = new Map<number, number>();
        const productByBugId = new Map<number, number | undefined>([
            [81001, 12],
            [81002, 99],
            [81003, undefined],
        ]);
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => {
                detailCalls.set(bugId, (detailCalls.get(bugId) ?? 0) + 1);
                const product = productByBugId.get(bugId);
                return {
                    bug: {
                        id: bugId,
                        title: `Scoped Bug ${bugId}`,
                        status: 'active',
                        ...(product !== undefined && { product }),
                        steps: 'Steps',
                        files: {},
                    },
                    actions: [],
                };
            },
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        let agentNewSessionCalls = 0;
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            allowedProductIds: [12, 15],
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => {
                    agentNewSessionCalls += 1;
                    return {
                        sessionId: 'acp-scoped-1',
                        prompt: async () => makePromptResult('acp-scoped-1', 'In-scope analysis.'),
                    };
                },
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => undefined,
            }),
        });

        // 1. Out-of-scope product is rejected in BOTH normal openSession and forceOpenSession with zero DB/worktree residue
        await assert.rejects(
            () => manager.openSession(81002, { source: 'feishu', skipIfZenTaoTerminal: true }),
            (err: unknown) =>
                err instanceof SessionError &&
                err.kind === 'product_mismatch' &&
                err.bugProductId === 99 &&
                err.bugId === 81002,
        );
        await assert.rejects(
            () => manager.forceOpenSession(81002, { source: 'feishu' }),
            (err: unknown) =>
                err instanceof SessionError &&
                err.kind === 'product_mismatch' &&
                err.bugProductId === 99,
        );
        assert.equal(store.getSession(81002), undefined);
        await assert.rejects(() => access(path.join(worktreeRootDir, 'bug-81002')));

        // 2. Bug missing product field is also rejected on forceOpenSession
        await assert.rejects(
            () => manager.forceOpenSession(81003, { source: 'feishu' }),
            (err: unknown) =>
                err instanceof SessionError &&
                err.kind === 'product_mismatch' &&
                err.bugProductId === undefined,
        );
        assert.equal(store.getSession(81003), undefined);
        assert.equal(agentNewSessionCalls, 0);

        // 3. In-scope bug opens normally and reuses preFetchedDetail (only 1 getBugDetail call)
        const opened = await manager.openSession(81001, {
            source: 'feishu',
            skipIfZenTaoTerminal: true,
        });
        assert.equal(opened.action, 'opened');
        assert.equal(opened.session.status, 'active');
        assert.equal(detailCalls.get(81001), 1);
        assert.equal(agentNewSessionCalls, 1);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
