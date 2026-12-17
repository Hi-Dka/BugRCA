import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { createBugRcaApp, type BugRcaAppNotification, type BugRcaAppZenTao } from '../src/app';
import { ConfigError, loadBugRcaConfig, resolveConfigPath, validateBugRcaConfig } from '../src/config';
import { CardBuilder, type MessageEvent, type MessageHandler } from '../src/notification';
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

        // Concurrent/repeated stop calls cleanly terminate without error
        await Promise.all([app.stop(), app.stop()]);
        assert.equal(notificationStopped, true);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
