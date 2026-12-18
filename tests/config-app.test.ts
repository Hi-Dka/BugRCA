import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { createReadOnlyExecutePermissionHandler } from '../src/agent';
import { createBugRcaApp, type BugRcaAppNotification, type BugRcaAppZenTao } from '../src/app';
import { ConfigError, loadBugRcaConfig, resolveConfigPath, validateBugRcaConfig } from '../src/config';
import {
    CardBuilder,
    type CardActionHandler,
    type MessageEvent,
    type MessageHandler,
} from '../src/notification';
import { type SessionAgentClient } from '../src/session';
import { execGit } from '../src/utils';
import { toBugId } from '../src/zentao';

test('resolveConfigPath and loadBugRcaConfig load .ts config files, resolve relative paths, and validate inputs', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-config-'));
    const prevEnv = process.env['BUGRCA_CONFIG'];
    try {
        delete process.env['BUGRCA_CONFIG'];
        assert.equal(resolveConfigPath(undefined, tmpRoot), path.join(tmpRoot, 'bugrca.config.ts'));

        await assert.rejects(
            () => loadBugRcaConfig({ cwd: tmpRoot }),
            (err: unknown) =>
                err instanceof ConfigError && err.message.includes('bugrca.config.example.ts'),
        );

        const cfgFile = path.join(tmpRoot, 'custom.config.ts');
        const configIndexUrl = path.resolve('src/config/index.ts');
        await writeFile(
            cfgFile,
            `import { defineConfig } from ${JSON.stringify(configIndexUrl)};
export default defineConfig({
    zentao: {
        baseUrl: 'https://zd.example.com',
        account: 'alice',
        password: 'secret',
    },
    feishu: {
        appId: 'cli_123',
        appSecret: 'sec_456',
        maxCardMarkdownLength: 3500,
    },
    session: {
        repoPath: './repo',
        worktreeRootDir: './worktrees',
        workspaceFilePath: './bugs.code-workspace',
    },
    agent: {
        provider: 'opencode',
        timeoutMs: 120000,
    },
    storage: {
        dbPath: './state/app.sqlite',
    },
    poller: {
        enabled: true,
        intervalMs: 30000,
    },
});
`,
            'utf8',
        );

        process.env['BUGRCA_CONFIG'] = cfgFile;
        const loaded = await loadBugRcaConfig({ cwd: tmpRoot });
        assert.equal(loaded.configPath, cfgFile);
        assert.equal(loaded.zentao.baseUrl, 'https://zd.example.com');
        assert.equal(loaded.feishu.maxCardMarkdownLength, 3500);
        assert.equal(loaded.session.repoPath, path.join(tmpRoot, 'repo'));
        assert.equal(loaded.session.worktreeRootDir, path.join(tmpRoot, 'worktrees'));
        assert.equal(loaded.session.workspaceFilePath, path.join(tmpRoot, 'bugs.code-workspace'));
        assert.equal(loaded.storage.dbPath, path.join(tmpRoot, 'state', 'app.sqlite'));
        assert.equal(loaded.poller.enabled, true);
        assert.equal(loaded.poller.intervalMs, 30000);

        // Example template at repository root loads cleanly as valid config shape
        const exampleLoaded = await loadBugRcaConfig({
            configPath: path.resolve('bugrca.config.example.ts'),
        });
        assert.equal(exampleLoaded.agent.provider, 'opencode');
        assert.equal(exampleLoaded.poller.enabled, true);

        // Validation errors throw ConfigError
        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: '', account: 'a', password: 'b' },
                        feishu: { appId: 'id', appSecret: 'sec' },
                        session: { repoPath: '/r', worktreeRootDir: '/w', workspaceFilePath: '/f' },
                        agent: { provider: 'opencode' },
                    },
                    tmpRoot,
                ),
            ConfigError,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b' },
                        feishu: { appId: 'id', appSecret: 'sec' },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            mcpServers: [{ url: 'http://127.0.0.1:9090/mcp' }],
                        },
                        agent: { provider: 'opencode' },
                    },
                    tmpRoot,
                ),
            /mcpServers\[0\]/,
        );

        const withMcp = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b' },
                feishu: { appId: 'id', appSecret: 'sec' },
                session: {
                    repoPath: '/r',
                    worktreeRootDir: '/w',
                    workspaceFilePath: '/f',
                    mcpServers: [
                        {
                            type: 'http',
                            name: 'zentao',
                            url: 'http://127.0.0.1:9090/zentao/mcp',
                            headers: [],
                        },
                    ],
                },
                agent: { provider: 'opencode' },
            },
            tmpRoot,
        );
        assert.equal(withMcp.session.mcpServers?.[0]?.name, 'zentao');

        const withAllowlist = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b' },
                feishu: {
                    appId: 'id',
                    appSecret: 'sec',
                    allowedUserIds: [' emp_1 ', 'emp_2'],
                    allowedOpenIds: [' ou_1 '],
                },
                session: { repoPath: '/r', worktreeRootDir: '/w', workspaceFilePath: '/f' },
                agent: { provider: 'opencode' },
            },
            tmpRoot,
        );
        assert.deepEqual(withAllowlist.feishu.allowedUserIds, ['emp_1', 'emp_2']);
        assert.deepEqual(withAllowlist.feishu.allowedOpenIds, ['ou_1']);

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b' },
                        feishu: {
                            appId: 'id',
                            appSecret: 'sec',
                            allowedUserIds: 'emp_1',
                        },
                        session: { repoPath: '/r', worktreeRootDir: '/w', workspaceFilePath: '/f' },
                        agent: { provider: 'opencode' },
                    },
                    tmpRoot,
                ),
            /allowedUserIds/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b' },
                        feishu: {
                            appId: 'id',
                            appSecret: 'sec',
                            allowedOpenIds: ['ou_1', '   '],
                        },
                        session: { repoPath: '/r', worktreeRootDir: '/w', workspaceFilePath: '/f' },
                        agent: { provider: 'opencode' },
                    },
                    tmpRoot,
                ),
            /allowedOpenIds\[1\]/,
        );
    } finally {
        if (prevEnv === undefined) {
            delete process.env['BUGRCA_CONFIG'];
        } else {
            process.env['BUGRCA_CONFIG'] = prevEnv;
        }
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp wires ZenTao, SessionManager, FeishuRouter, poller, and graceful stop', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-'));
    try {
        const repoDir = path.join(tmpRoot, 'repo');
        await mkdir(repoDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: repoDir });
        await execGit(['config', 'user.name', 'Test'], { cwd: repoDir });
        await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), 'hi\n', 'utf8');
        await execGit(['add', 'README.md'], { cwd: repoDir });
        await execGit(['commit', '-m', 'init'], { cwd: repoDir });

        const config = validateBugRcaConfig(
            {
                zentao: {
                    baseUrl: 'https://zd.example.com',
                    account: 'alice',
                    password: 'secret',
                },
                feishu: {
                    appId: 'cli_123',
                    appSecret: 'sec_456',
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                },
                agent: { provider: 'opencode' },
                storage: { dbPath: path.join(tmpRoot, 'data', 'app.sqlite') },
                poller: { enabled: true, intervalMs: 60_000 },
            },
            tmpRoot,
        );

        let loginCalled = false;
        let pollSyncCount = 0;
        let notificationStarted = false;
        let notificationStopped = false;
        let messageHandler: MessageHandler | undefined;
        const replies: Array<{ messageId: string; card: unknown }> = [];

        const mockZenTao: BugRcaAppZenTao = {
            login: async (account, password) => {
                assert.equal(account, 'alice');
                assert.equal(password, 'secret');
                loginCalled = true;
            },
            getAllBugs: async () => {
                pollSyncCount += 1;
                return [];
            },
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: 'Sample bug',
                    status: 'active',
                    steps: '<p>Reproduce</p>',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const mockNotification: BugRcaAppNotification = {
            onMessage: (handler) => {
                messageHandler = handler;
                return () => {
                    messageHandler = undefined;
                };
            },
            replyCard: async (messageId, card) => {
                replies.push({ messageId, card });
                return { messageId: `reply-${replies.length}` };
            },
            createCard: () => new CardBuilder(),
            start: async () => {
                notificationStarted = true;
            },
            stop: async () => {
                notificationStopped = true;
            },
        };

        const mockAgentFactory = (): SessionAgentClient => ({
            connect: async () => ({
                protocolVersion: PROTOCOL_VERSION,
                agentInfo: { name: 'mock', version: '1.0.0' },
                agentCapabilities: { loadSession: true },
            }),
            getCapabilities: () => ({ loadSession: true }),
            newSession: async () => ({
                sessionId: 'acp-app-1',
                prompt: async () => ({
                    sessionId: 'acp-app-1',
                    stopReason: 'end_turn',
                    text: 'Root cause summary',
                    thoughts: '',
                    updates: [],
                    response: { stopReason: 'end_turn' },
                }),
            }),
            loadSession: async ({ sessionId }) => ({
                sessionId,
                prompt: async () => ({
                    sessionId,
                    stopReason: 'end_turn',
                    text: 'ok',
                    thoughts: '',
                    updates: [],
                    response: { stopReason: 'end_turn' },
                }),
            }),
            close: async () => undefined,
        });

        const app = createBugRcaApp(config, {
            createZenTaoClient: () => mockZenTao,
            createNotificationClient: () => mockNotification,
            agentClientFactory: mockAgentFactory,
        });

        await app.start();
        assert.equal(loginCalled, true);
        assert.equal(notificationStarted, true);
        assert.ok(messageHandler);

        // Dispatch a Feishu analysis message and verify session, workspace, and BugLog creation
        const event: MessageEvent = {
            messageId: 'msg_1',
            chatId: 'chat_1',
            chatType: 'p2p',
            messageType: 'text',
            text: '/453560 analysis',
            content: '{"text":"/453560 analysis"}',
            sender: { openId: 'ou_1' },
            raw: {},
        };
        await messageHandler!(event);
        await app.router.waitForIdle();

        const session = app.store.getSession(toBugId(453560));
        assert.equal(session?.status, 'active');
        assert.ok(session?.bugLogDir);
        await access(path.join(session.bugLogDir, 'bug.md'));

        const wsRaw = JSON.parse(await readFile(config.session.workspaceFilePath, 'utf8')) as {
            folders: Array<{ name?: string; path: string }>;
        };
        assert.equal(wsRaw.folders[0]?.name, 'Bug#453560: Sample bug');
        assert.match(
            JSON.stringify(replies[1]?.card),
            /https:\/\/zd\.example\.com\/bug-view-453560\.html/,
        );
        assert.ok(pollSyncCount >= 1);

        // Verify createBugRcaApp wired ZenTao into FeishuRouter for live /<bugId> status queries
        let getDetailCalls = 0;
        const origGetBugDetail = mockZenTao.getBugDetail;
        mockZenTao.getBugDetail = async (id) => {
            getDetailCalls += 1;
            return origGetBugDetail(id);
        };
        await messageHandler!({
            messageId: 'msg_status_1',
            chatId: 'chat_1',
            chatType: 'p2p',
            messageType: 'text',
            text: '/453560 status',
            content: '{"text":"/453560 status"}',
            sender: { openId: 'ou_1' },
            raw: {},
        });
        await app.router.waitForIdle();
        assert.equal(getDetailCalls, 1);
        const statusReply = replies.find((r) => r.messageId === 'msg_status_1');
        assert.ok(statusReply);
        assert.match(JSON.stringify(statusReply.card), /\*\*报告状态\*\*\\n已完成/);

        // Concurrent/repeated stop calls cleanly terminate without error
        await Promise.all([app.stop(), app.stop()]);
        assert.equal(notificationStopped, true);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp composes Feishu interactive permission approval when notification supports card actions', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-perm-'));
    try {
        const repoDir = path.join(tmpRoot, 'repo');
        await mkdir(repoDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: repoDir });
        await execGit(['config', 'user.name', 'Test'], { cwd: repoDir });
        await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), 'hi\n', 'utf8');
        await execGit(['add', 'README.md'], { cwd: repoDir });
        await execGit(['commit', '-m', 'init'], { cwd: repoDir });

        const config = validateBugRcaConfig(
            {
                zentao: {
                    baseUrl: 'https://zd.example.com',
                    account: 'alice',
                    password: 'secret',
                },
                feishu: {
                    appId: 'cli_123',
                    appSecret: 'sec_456',
                    permissionApproval: {
                        enabled: true,
                        timeoutMs: 10_000,
                    },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                },
                agent: {
                    provider: 'opencode',
                    onPermissionRequest: createReadOnlyExecutePermissionHandler(),
                },
                storage: { dbPath: path.join(tmpRoot, 'data', 'app.sqlite') },
                poller: { enabled: false },
            },
            tmpRoot,
        );

        let messageHandler: MessageHandler | undefined;
        const cardActionHandlers = new Set<CardActionHandler>();
        const sentPermCards: Array<{ messageId: string; card: unknown }> = [];

        const mockNotification: BugRcaAppNotification = {
            onMessage: (handler) => {
                messageHandler = handler;
                return () => {
                    messageHandler = undefined;
                };
            },
            onCardAction: (handler) => {
                cardActionHandlers.add(handler);
                return () => {
                    cardActionHandlers.delete(handler);
                };
            },
            replyCard: async (messageId, card) => {
                const payload = card instanceof CardBuilder ? card.build() : card;
                if (JSON.stringify(payload).includes('权限审批')) {
                    sentPermCards.push({ messageId, card: payload });
                }
                return { messageId: `reply-${sentPermCards.length}` };
            },
            sendCard: async () => ({ messageId: 'send-1' }),
            patchCard: async () => undefined,
            createCard: () => new CardBuilder(),
            start: async () => undefined,
            stop: async () => undefined,
        };

        let receivedDecision: unknown;
        const app = createBugRcaApp(config, {
            createZenTaoClient: () => ({
                login: async () => undefined,
                getAllBugs: async () => [],
                getBugDetail: async (bugId) => ({
                    bug: {
                        id: bugId,
                        title: 'Permission escalation bug',
                        status: 'active',
                        steps: 'Reproduce',
                        files: {},
                    },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            }),
            createNotificationClient: () => mockNotification,
            agentClientFactory: (_cwd, agentCfg): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-perm-1',
                    prompt: async () => {
                        const handler = agentCfg.onPermissionRequest;
                        assert.ok(handler);
                        const decisionPromise = Promise.resolve(
                            handler({
                                sessionId: 'acp-perm-1',
                                toolCallId: 'tc-loop',
                                kind: 'execute',
                                title: 'Loop logs',
                                rawInput: { command: 'for f in *.log; do echo "$f"; done' },
                                options: [
                                    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
                                    { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
                                ],
                                rawRequest: {
                                    sessionId: 'acp-perm-1',
                                    toolCall: { toolCallId: 'tc-loop' },
                                    options: [],
                                },
                            }),
                        );
                        await new Promise((resolve) => setTimeout(resolve, 15));
                        assert.equal(sentPermCards.length, 1);
                        const serialized = JSON.stringify(sentPermCards[0]?.card);
                        const match = /"requestId":"([^"]+)"/.exec(serialized);
                        assert.ok(match?.[1]);
                        for (const handler of cardActionHandlers) {
                            await handler({
                                actionTag: 'button',
                                actionValue: {
                                    kind: 'bugrca_permission',
                                    requestId: match[1],
                                    decision: 'allow_once',
                                },
                                raw: {},
                            });
                        }
                        receivedDecision = await decisionPromise;
                        return {
                            sessionId: 'acp-perm-1',
                            stopReason: 'end_turn',
                            text: 'Completed after user approval',
                            thoughts: '',
                            updates: [],
                            response: { stopReason: 'end_turn' },
                        };
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => ({
                        sessionId,
                        stopReason: 'end_turn',
                        text: 'ok',
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'end_turn' },
                    }),
                }),
                close: async () => undefined,
            }),
        });

        await app.start();
        await messageHandler!({
            messageId: 'om_trigger_perm',
            chatId: 'oc_trigger',
            chatType: 'p2p',
            messageType: 'text',
            text: '/463845 analysis',
            content: '{"text":"/463845 analysis"}',
            raw: {},
        });
        await app.router.waitForIdle();

        assert.equal(receivedDecision, 'allow_once');
        assert.equal(app.store.getSession(toBugId(463845))?.status, 'active');
        await app.stop();
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('validateBugRcaConfig validates poller.concurrency and createBugRcaApp runs poller sync with configured concurrency', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-poller-concurrency-'));
    try {
        const repoDir = path.join(tmpRoot, 'repo');
        await mkdir(repoDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: repoDir });
        await execGit(['config', 'user.name', 'Test'], { cwd: repoDir });
        await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), 'hi\n', 'utf8');
        await execGit(['add', 'README.md'], { cwd: repoDir });
        await execGit(['commit', '-m', 'init'], { cwd: repoDir });

        const defaultCfg = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret' },
                feishu: { appId: 'cli_1', appSecret: 'sec_1' },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees-default'),
                    workspaceFilePath: path.join(tmpRoot, 'default.code-workspace'),
                },
                agent: { provider: 'opencode' },
            },
            tmpRoot,
        );
        assert.equal(defaultCfg.poller.concurrency, 1);

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b' },
                        feishu: { appId: 'cli_1', appSecret: 'sec_1' },
                        session: { repoPath: '/r', worktreeRootDir: '/w', workspaceFilePath: '/f' },
                        agent: { provider: 'opencode' },
                        poller: { enabled: true, concurrency: 0 },
                    },
                    tmpRoot,
                ),
            /poller\.concurrency/,
        );
        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b' },
                        feishu: { appId: 'cli_1', appSecret: 'sec_1' },
                        session: { repoPath: '/r', worktreeRootDir: '/w', workspaceFilePath: '/f' },
                        agent: { provider: 'opencode' },
                        poller: { enabled: true, concurrency: 1.5 },
                    },
                    tmpRoot,
                ),
            /poller\.concurrency/,
        );

        const concurrentCfg = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret' },
                feishu: { appId: 'cli_1', appSecret: 'sec_1' },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                },
                agent: { provider: 'opencode' },
                storage: { dbPath: path.join(tmpRoot, 'data', 'app.sqlite') },
                poller: { enabled: true, intervalMs: 60_000, concurrency: 2 },
            },
            tmpRoot,
        );
        assert.equal(concurrentCfg.poller.concurrency, 2);

        let promptInFlight = 0;
        let maxPromptInFlight = 0;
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
                if (promptInFlight >= 2) {
                    releaseFirstPair();
                    return;
                }
                firstPairTimer = setTimeout(resolve, 1500);
            });
        const openedBugIds: number[] = [];

        const app = createBugRcaApp(concurrentCfg, {
            createZenTaoClient: () => ({
                login: async () => undefined,
                getAllBugs: async () => [
                    { id: toBugId(470001), title: 'Bug 1', status: 'active' },
                    { id: toBugId(470002), title: 'Bug 2', status: 'active' },
                    { id: toBugId(470003), title: 'Bug 3', status: 'active' },
                ],
                getBugDetail: async (bugId) => ({
                    bug: {
                        id: bugId,
                        title: `Bug ${bugId}`,
                        status: 'active',
                        steps: 'Steps',
                        assignedTo: 'alice',
                        files: {},
                    },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            }),
            createNotificationClient: () => ({
                onMessage: () => () => undefined,
                replyCard: async () => ({ messageId: 'reply-1' }),
                createCard: () => new CardBuilder(),
                start: async () => undefined,
                stop: async () => undefined,
            }),
            agentClientFactory: (cwd): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: `acp-${path.basename(cwd)}`,
                    prompt: async () => {
                        seenPrompts += 1;
                        const promptNum = seenPrompts;
                        promptInFlight += 1;
                        if (promptInFlight > maxPromptInFlight) {
                            maxPromptInFlight = promptInFlight;
                        }
                        if (promptInFlight >= 2) {
                            releaseFirstPair?.();
                        }
                        try {
                            if (promptNum === 1) {
                                await waitFirstPair();
                            } else {
                                await new Promise((resolve) => setTimeout(resolve, 10));
                            }
                            openedBugIds.push(Number(path.basename(cwd).replace('bug-', '')));
                            return {
                                sessionId: `acp-${path.basename(cwd)}`,
                                stopReason: 'end_turn',
                                text: 'Done',
                                thoughts: '',
                                updates: [],
                                response: { stopReason: 'end_turn' },
                            };
                        } finally {
                            promptInFlight -= 1;
                        }
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => ({
                        sessionId,
                        stopReason: 'end_turn',
                        text: 'ok',
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'end_turn' },
                    }),
                }),
                close: async () => undefined,
            }),
        });

        await app.start();
        const deadline = Date.now() + 2000;
        while (openedBugIds.length < 3 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 15));
        }
        await app.stop();

        assert.equal(maxPromptInFlight, 2);
        assert.deepEqual(openedBugIds.sort((a, b) => a - b), [470001, 470002, 470003]);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp delivers background poller permission requests and report cards via feishu.defaultUserId', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-poller-userid-'));
    try {
        const repoDir = path.join(tmpRoot, 'repo');
        await mkdir(repoDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: repoDir });
        await execGit(['config', 'user.name', 'Test'], { cwd: repoDir });
        await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), 'hi\n', 'utf8');
        await execGit(['add', 'README.md'], { cwd: repoDir });
        await execGit(['commit', '-m', 'init'], { cwd: repoDir });

        const config = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret' },
                feishu: {
                    appId: 'cli_123',
                    appSecret: 'sec_456',
                    defaultUserId: ' emp_007 ',
                    permissionApproval: { enabled: true, timeoutMs: 5000 },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                },
                agent: { provider: 'opencode' },
                storage: { dbPath: path.join(tmpRoot, 'data', 'app.sqlite') },
                poller: { enabled: true, intervalMs: 60_000, concurrency: 1 },
            },
            tmpRoot,
        );
        assert.equal(config.feishu.defaultUserId, 'emp_007');

        const cardActionHandlers = new Set<CardActionHandler>();
        const sentCards: Array<{ target: string; card: unknown }> = [];
        let receivedDecision: unknown;
        let bugOpened = false;

        const mockNotification: BugRcaAppNotification = {
            onMessage: () => () => undefined,
            onCardAction: (handler) => {
                cardActionHandlers.add(handler);
                return () => {
                    cardActionHandlers.delete(handler);
                };
            },
            replyCard: async () => ({ messageId: 'reply-unused' }),
            sendCard: async (target, card) => {
                sentCards.push({
                    target: target ? `${target.type}:${target.id}` : 'default',
                    card,
                });
                return { messageId: `om_sent_${sentCards.length}`, chatId: 'oc_dm_emp_007' };
            },
            patchCard: async () => undefined,
            createCard: () => new CardBuilder(),
            start: async () => undefined,
            stop: async () => undefined,
        };

        const app = createBugRcaApp(config, {
            createZenTaoClient: () => ({
                login: async () => undefined,
                getAllBugs: async () =>
                    bugOpened ? [] : [{ id: toBugId(480001), title: 'Poller user_id bug', status: 'active' }],
                getBugDetail: async (bugId) => ({
                    bug: {
                        id: bugId,
                        title: 'Poller user_id bug',
                        status: 'active',
                        steps: 'Reproduce',
                        assignedTo: 'alice',
                        files: {},
                    },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            }),
            createNotificationClient: () => mockNotification,
            agentClientFactory: (_cwd, agentCfg): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-poller-uid-1',
                    prompt: async () => {
                        const handler = agentCfg.onPermissionRequest;
                        assert.ok(handler);
                        const decisionPromise = Promise.resolve(
                            handler({
                                sessionId: 'acp-poller-uid-1',
                                toolCallId: 'tc-poller-1',
                                kind: 'execute',
                                title: 'Custom inspection',
                                rawInput: { command: 'for f in *.log; do echo "$f"; done' },
                                options: [
                                    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
                                    { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
                                ],
                                rawRequest: {
                                    sessionId: 'acp-poller-uid-1',
                                    toolCall: { toolCallId: 'tc-poller-1' },
                                    options: [],
                                },
                            }),
                        );
                        await new Promise((resolve) => setTimeout(resolve, 15));
                        assert.equal(sentCards[0]?.target, 'user_id:emp_007');
                        const match = /"requestId":"([^"]+)"/.exec(JSON.stringify(sentCards[0]?.card));
                        assert.ok(match?.[1]);
                        for (const h of cardActionHandlers) {
                            await h({
                                actionTag: 'button',
                                actionValue: {
                                    kind: 'bugrca_permission',
                                    requestId: match[1],
                                    decision: 'allow_once',
                                },
                                raw: {},
                            });
                        }
                        receivedDecision = await decisionPromise;
                        bugOpened = true;
                        return {
                            sessionId: 'acp-poller-uid-1',
                            stopReason: 'end_turn',
                            text: '## 结论摘要\n- **问题归因：** 完成后台分析',
                            thoughts: '',
                            updates: [],
                            response: { stopReason: 'end_turn' },
                        };
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => ({
                        sessionId,
                        stopReason: 'end_turn',
                        text: 'ok',
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'end_turn' },
                    }),
                }),
                close: async () => undefined,
            }),
        });

        await app.start();
        const deadline = Date.now() + 2000;
        while (sentCards.length < 2 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 15));
        }
        await app.stop();

        assert.equal(receivedDecision, 'allow_once');
        assert.equal(sentCards.length, 2);
        assert.equal(sentCards[0]?.target, 'user_id:emp_007');
        assert.equal(sentCards[1]?.target, 'chat_id:oc_dm_emp_007');
        assert.match(JSON.stringify(sentCards[1]?.card), /完成后台分析/);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp passes feishu allowedUserIds/allowedOpenIds through to FeishuRouter', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-allowlist-'));
    try {
        const config = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'sec' },
                feishu: {
                    appId: 'cli_123',
                    appSecret: 'sec_456',
                    allowedUserIds: ['u_allowed'],
                    allowedOpenIds: ['ou_allowed'],
                },
                session: {
                    repoPath: path.join(tmpRoot, 'repo'),
                    worktreeRootDir: path.join(tmpRoot, 'wt'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                },
                agent: { provider: 'opencode' },
                storage: { dbPath: ':memory:' },
            },
            tmpRoot,
        );

        let messageHandler: MessageHandler | undefined;
        const replies: string[] = [];
        const app = createBugRcaApp(config, {
            createZenTaoClient: () => ({
                login: async () => undefined,
                getAllBugs: async () => [],
                getBugDetail: async () => {
                    throw new Error('unused');
                },
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            }),
            createNotificationClient: () => ({
                onMessage: (h) => {
                    messageHandler = h;
                    return () => undefined;
                },
                replyCard: async (messageId) => {
                    replies.push(messageId);
                    return { messageId: `reply_${replies.length}` };
                },
                createCard: () => new CardBuilder(),
                start: async () => undefined,
                stop: async () => undefined,
            }),
        });

        await app.start();
        assert.ok(messageHandler);
        await messageHandler({
            messageId: 'm_denied',
            chatId: 'oc_1',
            chatType: 'p2p',
            messageType: 'text',
            text: '/help',
            content: '{"text":"/help"}',
            sender: { userId: 'u_other', openId: 'ou_other' },
            raw: {},
        });
        assert.deepEqual(replies, []);

        await messageHandler({
            messageId: 'm_ok',
            chatId: 'oc_1',
            chatType: 'p2p',
            messageType: 'text',
            text: '/help',
            content: '{"text":"/help"}',
            sender: { openId: 'ou_allowed' },
            raw: {},
        });
        assert.deepEqual(replies, ['m_ok']);
        await app.stop();
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
