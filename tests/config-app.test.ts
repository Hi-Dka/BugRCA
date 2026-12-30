import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { AgentError, createReadOnlyExecutePermissionHandler } from '@bugrca/client';
import { createBugRcaApp, type BugRcaAppNotification, type BugRcaAppZenTao } from '@bugrca/client';
import { ConfigError, loadBugRcaConfig, resolveConfigPath, validateBugRcaConfig } from '@bugrca/client';
import { GatewayClient } from '@bugrca/gateway';
import {
    CardBuilder,
    type CardActionHandler,
    type MessageEvent,
    type MessageHandler,
} from '@bugrca/shared';
import { BugSessionStore, type SessionAgentClient } from '@bugrca/client';
import { addWorkspaceFolder, addWorktree, execGit, resolveRef } from '@bugrca/client';
import { toBugId } from '@bugrca/client';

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
        const configIndexUrl = path.resolve('packages/client/src/config/index.ts');
        await writeFile(
            cfgFile,
            `import { defineConfig } from ${JSON.stringify(configIndexUrl)};
export default defineConfig({
    zentao: {
        baseUrl: 'https://zd.example.com',
        account: 'alice',
        password: 'secret',
        productIds: [12, 15, 12],
    },
    feishu: {
        gatewayUrl: 'ws://127.0.0.1:8787/ws',
        email: 'alice@example.com',
        password: 'secret-password',
        defaultChatId: 'oc_group_1',
        maxCardMarkdownLength: 3500,
        permissionApproval: { enabled: true, timeoutMs: 60000 },
    },
    session: {
        repoPath: './repo',
        worktreeRootDir: './worktrees',
        workspaceFilePath: './bugs.code-workspace',
        promptTimeoutMs: 120000,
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
        assert.deepEqual(loaded.zentao.productIds, [12, 15]);
        assert.equal(loaded.feishu.maxCardMarkdownLength, 3500);
        assert.equal(loaded.session.repoPath, path.join(tmpRoot, 'repo'));
        assert.equal(loaded.session.worktreeRootDir, path.join(tmpRoot, 'worktrees'));
        assert.equal(loaded.session.workspaceFilePath, path.join(tmpRoot, 'bugs.code-workspace'));
        assert.equal(loaded.storage.dbPath, path.join(tmpRoot, 'state', 'app.sqlite'));
        assert.equal(loaded.poller.enabled, true);
        assert.equal(loaded.poller.intervalMs, 30000);

        // Example template at repository root loads cleanly as valid config shape including agent.prompts
        const exampleLoaded = await loadBugRcaConfig({
            configPath: path.resolve('bugrca.config.example.ts'),
        });
        assert.equal(exampleLoaded.agent.provider, 'opencode');
        assert.deepEqual(exampleLoaded.zentao.productIds, [1]);
        assert.equal(exampleLoaded.poller.enabled, true);

        // Missing, empty, or invalid zentao.productIds throws ConfigError
        for (const badProductIds of [undefined, [], [0], [-1], ['12']]) {
            assert.throws(
                () =>
                    validateBugRcaConfig(
                        {
                            zentao: {
                                baseUrl: 'https://zd.example.com',
                                account: 'a',
                                password: 'b',
                                ...(badProductIds !== undefined && { productIds: badProductIds }),
                            },
                            feishu: {
                                gatewayUrl: 'ws://127.0.0.1:8787/ws',
                                email: 'a@example.com',
                                password: 'sec',
                                defaultChatId: 'oc_1',
                                permissionApproval: { enabled: false },
                            },
                            session: {
                                repoPath: '/r',
                                worktreeRootDir: '/w',
                                workspaceFilePath: '/f',
                                promptTimeoutMs: 60000,
                            },
                            agent: { provider: 'opencode', timeoutMs: 60000 },
                        },
                        tmpRoot,
                    ),
                ConfigError,
            );
        }
        assert.ok(exampleLoaded.agent.prompts?.templates);
        assert.equal(exampleLoaded.agent.prompts.detailSeparator, '<!-- detail -->');
        assert.match(exampleLoaded.agent.prompts.templates.initial, /\{\{reportTemplate\}\}/);
        assert.match(exampleLoaded.agent.prompts.templates.reportTemplate, /<!-- detail -->/);

        // agent.prompts validation rejects missing required fields and missing/blank template files
        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60000,
                        },
                        agent: {
                            provider: 'opencode',
                            timeoutMs: 60000,
                            prompts: { initial: './only-initial.md' },
                        },
                    },
                    tmpRoot,
                ),
            ConfigError,
        );

        const missingPromptsCfg = path.join(tmpRoot, 'missing-prompts.config.ts');
        await writeFile(
            missingPromptsCfg,
            `import { defineConfig } from ${JSON.stringify(configIndexUrl)};
export default defineConfig({
    zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
    feishu: {
        gatewayUrl: 'ws://127.0.0.1:8787/ws',
        email: 'a@example.com',
        password: 'sec',
        defaultChatId: 'oc_1',
        permissionApproval: { enabled: false },
    },
    session: { repoPath: './repo', worktreeRootDir: './wt', workspaceFilePath: './b.code-workspace', promptTimeoutMs: 60000 },
    agent: {
        provider: 'opencode',
        timeoutMs: 60000,
        prompts: { initial: './does-not-exist.md', reportTemplate: './also-missing.md' },
    },
});
`,
            'utf8',
        );
        await assert.rejects(
            () => loadBugRcaConfig({ configPath: missingPromptsCfg }),
            ConfigError,
        );

        const blankTemplateDir = path.join(tmpRoot, 'blank-prompts');
        await mkdir(blankTemplateDir, { recursive: true });
        await writeFile(path.join(blankTemplateDir, 'initial.md'), '   \n  ', 'utf8');
        await writeFile(path.join(blankTemplateDir, 'report.md'), '## Summary', 'utf8');
        const blankPromptsCfg = path.join(tmpRoot, 'blank-prompts.config.ts');
        await writeFile(
            blankPromptsCfg,
            `import { defineConfig } from ${JSON.stringify(configIndexUrl)};
export default defineConfig({
    zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
    feishu: {
        gatewayUrl: 'ws://127.0.0.1:8787/ws',
        email: 'a@example.com',
        password: 'sec',
        defaultChatId: 'oc_1',
        permissionApproval: { enabled: false },
    },
    session: { repoPath: './repo', worktreeRootDir: './wt', workspaceFilePath: './b.code-workspace', promptTimeoutMs: 60000 },
    agent: {
        provider: 'opencode',
        timeoutMs: 60000,
        prompts: { initial: './blank-prompts/initial.md', reportTemplate: './blank-prompts/report.md' },
    },
});
`,
            'utf8',
        );
        await assert.rejects(
            () => loadBugRcaConfig({ configPath: blankPromptsCfg }),
            (err: unknown) => err instanceof ConfigError && err.message.includes('must not be empty'),
        );

        // Validation errors throw ConfigError (including legacy direct-mode configs missing gateway fields)
        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: '', account: 'a', password: 'b' },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                        },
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
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            appId: 'cli_legacy',
                            appSecret: 'sec_legacy',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /feishu\.gatewayUrl/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'https://not-ws.example.com',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /ws:\/\/ or wss:\/\//,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            allowedChatIds: [],
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /feishu\.allowedChatIds/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                            mcpServers: [{ url: 'http://127.0.0.1:9090/mcp' }],
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /mcpServers\[0\]/,
        );

        const withMcp = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'a@example.com',
                    password: 'sec',
                    defaultChatId: 'oc_1',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: '/r',
                    worktreeRootDir: '/w',
                    workspaceFilePath: '/f',
                    promptTimeoutMs: 60_000,
                    mcpServers: [
                        {
                            type: 'http',
                            name: 'zentao',
                            url: 'http://127.0.0.1:9090/zentao/mcp',
                            headers: [],
                        },
                    ],
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
            },
            tmpRoot,
        );
        assert.equal(withMcp.session.mcpServers?.[0]?.name, 'zentao');
        assert.equal(withMcp.feishu.permissionApproval?.enabled, false);

        const withAllowlist = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                feishu: {
                    gatewayUrl: 'wss://gw.example.com/ws',
                    email: 'a@example.com',
                    password: 'sec',
                    defaultChatId: ' oc_1 ',
                    allowedChatIds: [' oc_1 ', 'oc_2'],
                    botOpenId: ' ou_bot_1 ',
                    permissionApproval: { enabled: true, timeoutMs: 30_000 },
                    allowedUserIds: [' emp_1 ', 'emp_2'],
                    allowedOpenIds: [' ou_1 '],
                },
                session: {
                    repoPath: '/r',
                    worktreeRootDir: '/w',
                    workspaceFilePath: '/f',
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
            },
            tmpRoot,
        );
        assert.equal(withAllowlist.feishu.defaultChatId, 'oc_1');
        assert.deepEqual(withAllowlist.feishu.allowedChatIds, ['oc_1', 'oc_2']);
        assert.equal(withAllowlist.feishu.botOpenId, 'ou_bot_1');
        assert.deepEqual(withAllowlist.feishu.allowedUserIds, ['emp_1', 'emp_2']);
        assert.deepEqual(withAllowlist.feishu.allowedOpenIds, ['ou_1']);

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                            allowedUserIds: 'emp_1',
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /allowedUserIds/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                            allowedOpenIds: ['ou_1', '   '],
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /allowedOpenIds\[1\]/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode' },
                    },
                    tmpRoot,
                ),
            /agent\.timeoutMs/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /session\.promptTimeoutMs/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /feishu\.permissionApproval\.timeoutMs/,
        );

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: true, timeoutMs: 60_000 },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                    },
                    tmpRoot,
                ),
            /feishu\.permissionApproval\.timeoutMs.*session\.promptTimeoutMs/,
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
                    productIds: [1],
                },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_1',
                    permissionApproval: { enabled: true, timeoutMs: 30_000 },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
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
                    product: 1,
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
                prompt: async (input) => {
                    const match = /Report output file: (.+)/.exec(String(input));
                    if (match?.[1]) {
                        await writeFile(match[1].trim(), 'Root cause summary\n', 'utf8');
                    }
                    return {
                        sessionId: 'acp-app-1',
                        stopReason: 'end_turn',
                        text: 'Root cause summary',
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
        });

        const app = createBugRcaApp(config, {
            createZenTaoClient: () => mockZenTao,
            createNotificationClient: () => mockNotification,
            agentClientFactory: mockAgentFactory,
        });

        await app.start();
        try {
            assert.equal(loginCalled, true);
            assert.equal(notificationStarted, true);
            assert.ok(messageHandler);

            // Dispatch a Feishu group @bot analysis message and verify session, workspace, and BugLog creation
            const event: MessageEvent = {
                messageId: 'msg_1',
                chatId: 'oc_1',
                chatType: 'group',
                messageType: 'text',
                botOpenId: 'ou_bot_app',
                mentions: [{ key: '@_user_1', openId: 'ou_bot_app' }],
                text: '@_user_1 453560 analysis',
                content: '{"text":"@_user_1 453560 analysis"}',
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

            // Verify createBugRcaApp wired ZenTao into FeishuRouter for live @bot <bugId> status queries
            let getDetailCalls = 0;
            const origGetBugDetail = mockZenTao.getBugDetail;
            mockZenTao.getBugDetail = async (id) => {
                getDetailCalls += 1;
                return origGetBugDetail(id);
            };
            await messageHandler!({
                messageId: 'msg_status_1',
                chatId: 'oc_1',
                chatType: 'group',
                messageType: 'text',
                botOpenId: 'ou_bot_app',
                mentions: [{ key: '@_user_1', openId: 'ou_bot_app' }],
                text: '@_user_1 453560 status',
                content: '{"text":"@_user_1 453560 status"}',
                sender: { openId: 'ou_1' },
                raw: {},
            });
            await app.router.waitForIdle();
            assert.equal(getDetailCalls, 1);
            const statusReply = replies.find((r) => r.messageId === 'msg_status_1');
            assert.ok(statusReply);
            assert.match(JSON.stringify(statusReply.card), /\*\*报告状态\*\*\\n已完成/);
        } finally {
            // Concurrent/repeated stop calls cleanly terminate without error
            await Promise.all([app.stop(), app.stop()]);
        }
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
                    productIds: [1],
                },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_1',
                    permissionApproval: {
                        enabled: true,
                        timeoutMs: 10_000,
                    },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: {
                    provider: 'opencode',
                    timeoutMs: 30_000,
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
                if (JSON.stringify(payload).includes('bugrca_permission')) {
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
                        product: 1,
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
                                chatId: 'oc_1',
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
            chatId: 'oc_1',
            chatType: 'group',
            messageType: 'text',
            botOpenId: 'ou_bot_perm',
            mentions: [{ key: '@_user_1', openId: 'ou_bot_perm' }],
            text: '@_user_1 463845 analysis',
            content: '{"text":"@_user_1 463845 analysis"}',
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
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret', productIds: [1] },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_1',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees-default'),
                    workspaceFilePath: path.join(tmpRoot, 'default.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
            },
            tmpRoot,
        );
        assert.equal(defaultCfg.poller.concurrency, 1);

        assert.throws(
            () =>
                validateBugRcaConfig(
                    {
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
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
                        zentao: { baseUrl: 'https://zd.example.com', account: 'a', password: 'b', productIds: [1] },
                        feishu: {
                            gatewayUrl: 'ws://127.0.0.1:8787/ws',
                            email: 'a@example.com',
                            password: 'sec',
                            defaultChatId: 'oc_1',
                            permissionApproval: { enabled: false },
                        },
                        session: {
                            repoPath: '/r',
                            worktreeRootDir: '/w',
                            workspaceFilePath: '/f',
                            promptTimeoutMs: 60_000,
                        },
                        agent: { provider: 'opencode', timeoutMs: 30_000 },
                        poller: { enabled: true, concurrency: 1.5 },
                    },
                    tmpRoot,
                ),
            /poller\.concurrency/,
        );

        const concurrentCfg = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret', productIds: [1] },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_1',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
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
                        product: 1,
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

test('createBugRcaApp delivers background poller permission requests and report cards via feishu.defaultChatId', async () => {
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
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret', productIds: [1] },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: ' oc_poller_1 ',
                    permissionApproval: { enabled: true, timeoutMs: 5000 },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
                storage: { dbPath: path.join(tmpRoot, 'data', 'app.sqlite') },
                poller: { enabled: true, intervalMs: 60_000, concurrency: 1 },
            },
            tmpRoot,
        );
        assert.equal(config.feishu.defaultChatId, 'oc_poller_1');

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
                        product: 1,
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
                        assert.equal(sentCards[0]?.target, 'chat_id:oc_poller_1');
                        const match = /"requestId":"([^"]+)"/.exec(JSON.stringify(sentCards[0]?.card));
                        assert.ok(match?.[1]);
                        for (const h of cardActionHandlers) {
                            await h({
                                chatId: 'oc_poller_1',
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
        assert.equal(sentCards[0]?.target, 'chat_id:oc_poller_1');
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
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'sec', productIds: [1] },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_1',
                    permissionApproval: { enabled: false },
                    allowedUserIds: ['u_allowed'],
                    allowedOpenIds: ['ou_allowed'],
                },
                session: {
                    repoPath: path.join(tmpRoot, 'repo'),
                    worktreeRootDir: path.join(tmpRoot, 'wt'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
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
            chatType: 'group',
            messageType: 'text',
            botOpenId: 'ou_bot_acl',
            mentions: [{ key: '@_user_1', openId: 'ou_bot_acl' }],
            text: '@_user_1 help',
            content: '{"text":"@_user_1 help"}',
            sender: { userId: 'u_other', openId: 'ou_other' },
            raw: {},
        });
        assert.deepEqual(replies, []);

        await messageHandler({
            messageId: 'm_ok',
            chatId: 'oc_1',
            chatType: 'group',
            messageType: 'text',
            botOpenId: 'ou_bot_acl',
            mentions: [{ key: '@_user_1', openId: 'ou_bot_acl' }],
            text: '@_user_1 help',
            content: '{"text":"@_user_1 help"}',
            sender: { openId: 'ou_allowed' },
            raw: {},
        });
        assert.deepEqual(replies, ['m_ok']);
        await app.stop();
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp settles and patches pending Feishu permission approval card when ACP turn times out', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-turn-timeout-'));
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
                    productIds: [1],
                },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_1',
                    permissionApproval: {
                        enabled: true,
                        timeoutMs: 30_000,
                    },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: {
                    provider: 'opencode',
                    timeoutMs: 30_000,
                    onPermissionRequest: createReadOnlyExecutePermissionHandler(),
                },
                storage: { dbPath: path.join(tmpRoot, 'data', 'app.sqlite') },
                poller: { enabled: false },
            },
            tmpRoot,
        );

        let messageHandler: MessageHandler | undefined;
        const patchedCards: Array<{ messageId: string; serialized: string }> = [];
        const sentPermMessageIds: string[] = [];

        const app = createBugRcaApp(config, {
            createZenTaoClient: () => ({
                login: async () => undefined,
                getAllBugs: async () => [],
                getBugDetail: async (bugId) => ({
                    bug: {
                        id: bugId,
                        title: 'Turn timeout permission bug',
                        status: 'active',
                        product: 1,
                        steps: 'Reproduce',
                        files: {},
                    },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            }),
            createNotificationClient: () => ({
                onMessage: (h) => {
                    messageHandler = h;
                    return () => undefined;
                },
                onCardAction: () => () => undefined,
                replyCard: async (_messageId, card) => {
                    const payload = card instanceof CardBuilder ? card.build() : card;
                    const msgId = `reply-${Date.now()}-${Math.random()}`;
                    if (JSON.stringify(payload).includes('bugrca_permission')) {
                        sentPermMessageIds.push(msgId);
                    }
                    return { messageId: msgId };
                },
                sendCard: async () => ({ messageId: 'send-1' }),
                patchCard: async (messageId, card) => {
                    const payload = card instanceof CardBuilder ? card.build() : card;
                    patchedCards.push({ messageId, serialized: JSON.stringify(payload) });
                },
                createCard: () => new CardBuilder(),
                start: async () => undefined,
                stop: async () => undefined,
            }),
            agentClientFactory: (_cwd, agentCfg): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-timeout-1',
                    prompt: async () => {
                        const handler = agentCfg.onPermissionRequest;
                        assert.ok(handler);
                        const pendingApproval = handler({
                            sessionId: 'acp-timeout-1',
                            toolCallId: 'tc-timeout',
                            kind: 'execute',
                            title: 'Run heavy script',
                            rawInput: { command: 'sleep 999' },
                            options: [
                                { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
                                { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
                            ],
                            rawRequest: {
                                sessionId: 'acp-timeout-1',
                                toolCall: { toolCallId: 'tc-timeout' },
                                options: [],
                            },
                        });
                        // Simulate ACP turn timing out before user clicks approval card
                        await new Promise((resolve) => setTimeout(resolve, 20));
                        void Promise.resolve(pendingApproval).catch(() => undefined);
                        throw AgentError.timeout('session/prompt', 30_000);
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => {
                        throw new Error('unused');
                    },
                }),
                close: async () => undefined,
            }),
        });

        await app.start();
        await messageHandler!({
            messageId: 'om_trigger_timeout_perm',
            chatId: 'oc_1',
            chatType: 'group',
            messageType: 'text',
            botOpenId: 'ou_bot_timeout',
            mentions: [{ key: '@_user_1', openId: 'ou_bot_timeout' }],
            text: '@_user_1 463846 analysis',
            content: '{"text":"@_user_1 463846 analysis"}',
            raw: {},
        });
        await app.router.waitForIdle();

        assert.equal(sentPermMessageIds.length, 1);
        const permPatch = patchedCards.find((p) => p.messageId === sentPermMessageIds[0]);
        assert.ok(permPatch, 'expected pending permission card to be patched');
        assert.match(permPatch.serialized, /超时/);
        assert.doesNotMatch(permPatch.serialized, /bugrca_permission/);
        assert.equal(app.store.getSession(toBugId(463846))?.status, 'failed');
        await app.stop();
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp wires onBackgroundError to emit fallback notice card when router background task throws', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-bg-error-'));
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
                    productIds: [1],
                },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_1',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'worktrees'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
                storage: { dbPath: path.join(tmpRoot, 'data', 'app.sqlite') },
                poller: { enabled: false },
            },
            tmpRoot,
        );

        let messageHandler: MessageHandler | undefined;
        let sendCalls = 0;
        const sentFallbackCards: string[] = [];

        const app = createBugRcaApp(config, {
            createZenTaoClient: () => ({
                login: async () => undefined,
                getAllBugs: async () => [],
                getBugDetail: async (bugId) => ({
                    bug: {
                        id: bugId,
                        title: 'BG error test',
                        status: 'active',
                        product: 1,
                        steps: 'repro',
                        files: {},
                    },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            }),
            createNotificationClient: () => ({
                onMessage: (h) => {
                    messageHandler = h;
                    return () => undefined;
                },
                replyCard: async () => {
                    throw new Error('reply network down');
                },
                sendCard: async (_target, card) => {
                    sendCalls += 1;
                    const payload = card instanceof CardBuilder ? card.build() : card;
                    if (sendCalls <= 2) {
                        throw new Error('primary sendCard down');
                    }
                    sentFallbackCards.push(JSON.stringify(payload));
                    return { messageId: `bg-notice-${sendCalls}` };
                },
                createCard: () => new CardBuilder(),
                start: async () => undefined,
                stop: async () => undefined,
            }),
        });

        await app.start();
        await messageHandler!({
            messageId: 'm_bg_err_list',
            chatId: 'oc_1',
            chatType: 'group',
            messageType: 'text',
            botOpenId: 'ou_bot_bg',
            mentions: [{ key: '@_user_1', openId: 'ou_bot_bg' }],
            text: '@_user_1 list',
            content: '{"text":"@_user_1 list"}',
            raw: {},
        });
        await app.router.waitForIdle();

        assert.equal(sentFallbackCards.length, 1);
        assert.match(sentFallbackCards[0]!, /后台处理异常/);
        assert.match(sentFallbackCards[0]!, /primary sendCard down/);
        await app.stop();
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp recovers orphaned analyzing sessions on start before poller and Feishu traffic run', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-startup-recover-'));
    try {
        const repoDir = path.join(tmpRoot, 'repo');
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugs.code-workspace');
        const dbPath = path.join(tmpRoot, 'data', 'app.sqlite');
        await mkdir(repoDir, { recursive: true });
        await mkdir(worktreeRootDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: repoDir });
        await execGit(['config', 'user.name', 'Test'], { cwd: repoDir });
        await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), 'hi\n', 'utf8');
        await execGit(['add', 'README.md'], { cwd: repoDir });
        await execGit(['commit', '-m', 'init'], { cwd: repoDir });

        const orphanWt = path.join(worktreeRootDir, 'bug-74001');
        const orphanBranch = 'rca/bug-74001';
        await addWorktree(repoDir, { path: orphanWt, branch: orphanBranch, branchMode: 'reset' });
        await addWorkspaceFolder(workspaceFilePath, { path: orphanWt, name: 'Bug#74001' });

        // Simulate unclean shutdown leaving 74001 stuck in analyzing
        const preStore = new BugSessionStore({ dbPath });
        preStore.claimForOpen({
            bugId: 74001,
            title: 'Orphaned analyzing bug',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: orphanBranch,
            worktreePath: orphanWt,
        });
        preStore.close();

        const timeline: string[] = [];
        const config = validateBugRcaConfig(
            {
                zentao: {
                    baseUrl: 'https://zd.example.com',
                    account: 'alice',
                    password: 'secret',
                    productIds: [1],
                },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_owner',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir,
                    workspaceFilePath,
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
                storage: { dbPath },
                poller: { enabled: true, intervalMs: 60_000 },
            },
            tmpRoot,
        );

        let polledDone!: () => void;
        const polled = new Promise<void>((resolve) => {
            polledDone = resolve;
        });

        const app = createBugRcaApp(config, {
            createZenTaoClient: () => ({
                login: async () => {
                    timeline.push('login');
                },
                getAllBugs: async () => {
                    timeline.push('poller');
                    return [{ id: toBugId(74001), title: 'Orphaned analyzing bug' }];
                },
                getBugDetail: async (bugId) => ({
                    bug: {
                        id: bugId,
                        title: 'Orphaned analyzing bug',
                        status: 'active',
                        product: 1,
                        assignedTo: 'alice',
                        steps: 'repro',
                        files: {},
                    },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            }),
            createNotificationClient: () => ({
                onMessage: () => () => undefined,
                replyCard: async () => ({ messageId: 'reply-1' }),
                sendCard: async () => ({ messageId: 'send-1' }),
                createCard: () => new CardBuilder(),
                start: async () => {
                    timeline.push(`notification.start:${app.store.getSession(74001)?.status ?? 'missing'}`);
                },
                stop: async () => undefined,
            }),
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-startup-rec-1',
                    prompt: async () => {
                        polledDone();
                        return {
                            sessionId: 'acp-startup-rec-1',
                            stopReason: 'end_turn',
                            text: '## 结论摘要\n自愈后重新分析完成。',
                            thoughts: '',
                            updates: [],
                            response: { stopReason: 'end_turn' },
                        };
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => {
                        throw new Error('unused');
                    },
                }),
                close: async () => undefined,
            }),
        });

        await app.start();
        await polled;
        const waitDeadline = Date.now() + 2_000;
        while (app.store.getSession(74001)?.status !== 'active' && Date.now() < waitDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await app.stop();

        // Recovery moved 74001 out of analyzing -> failed BEFORE notification.start(), then poller re-opened it to active
        assert.equal(timeline[0], 'login');
        assert.equal(timeline[1], 'notification.start:failed');
        assert.equal(timeline[2], 'poller');
        const postStore = new BugSessionStore({ dbPath });
        try {
            assert.equal(postStore.getSession(74001)?.status, 'active');
        } finally {
            postStore.close();
        }
        assert.ok(await resolveRef(repoDir, orphanBranch));
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp instantiates GatewayClient by default', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-gw-default-'));
    try {
        const config = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret', productIds: [1] },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_group_1',
                    permissionApproval: { enabled: true, timeoutMs: 30_000 },
                },
                session: {
                    repoPath: path.join(tmpRoot, 'repo'),
                    worktreeRootDir: path.join(tmpRoot, 'wt'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
                storage: { dbPath: ':memory:' },
            },
            tmpRoot,
        );
        const app = createBugRcaApp(config);
        assert.ok(app.notification instanceof GatewayClient);
        await app.stop();
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('createBugRcaApp wires user-configured agent.prompts templates into SessionManager and FeishuRouter', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-app-prompts-'));
    try {
        const repoDir = path.join(tmpRoot, 'repo');
        await mkdir(repoDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: repoDir });
        await execGit(['config', 'user.email', 'test@example.com'], { cwd: repoDir });
        await execGit(['config', 'user.name', 'Test User'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), '# test\n', 'utf8');
        await execGit(['add', 'README.md'], { cwd: repoDir });
        await execGit(['commit', '-m', 'init'], { cwd: repoDir });

        const promptsDir = path.join(tmpRoot, 'prompts');
        await mkdir(promptsDir, { recursive: true });
        await writeFile(
            path.join(promptsDir, 'initial.md'),
            'CUSTOM_INIT Bug={{bugId}} Title={{bugTitle}}\n{{reportTemplate}}',
            'utf8',
        );
        await writeFile(
            path.join(promptsDir, 'report.md'),
            '## Custom Summary\n<!-- split -->\n## Custom Detail',
            'utf8',
        );

        const config = validateBugRcaConfig(
            {
                zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret', productIds: [1] },
                feishu: {
                    gatewayUrl: 'ws://127.0.0.1:8787/ws',
                    email: 'alice@example.com',
                    password: 'secret',
                    defaultChatId: 'oc_group_prompts',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: repoDir,
                    worktreeRootDir: path.join(tmpRoot, 'wt'),
                    workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
                    promptTimeoutMs: 60_000,
                },
                agent: {
                    provider: 'opencode',
                    timeoutMs: 30_000,
                    prompts: {
                        initial: './prompts/initial.md',
                        reportTemplate: './prompts/report.md',
                        detailSeparator: '<!-- split -->',
                    },
                },
                storage: { dbPath: ':memory:' },
            },
            tmpRoot,
        );

        const seenPrompts: string[] = [];
        const sentCards: unknown[] = [];
        const fakeNotification: BugRcaAppNotification = {
            onMessage: () => () => undefined,
            replyCard: async (_msgId, card) => {
                sentCards.push(card instanceof CardBuilder ? card.build() : card);
                return { messageId: 'om_r1', chatId: 'oc_group_prompts' };
            },
            sendCard: async (_target, card) => {
                sentCards.push(card instanceof CardBuilder ? card.build() : card);
                return { messageId: 'om_s1', chatId: 'oc_group_prompts' };
            },
            createCard: () => new CardBuilder(),
            start: async () => undefined,
            stop: async () => undefined,
        };
        const fakeZenTao: BugRcaAppZenTao = {
            login: async () => undefined,
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: 'Custom Prompt Bug',
                    status: 'active',
                    product: 1,
                    steps: 'steps',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const app = createBugRcaApp(config, {
            createZenTaoClient: () => fakeZenTao,
            createNotificationClient: () => fakeNotification,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-custom-1',
                    prompt: async (input) => {
                        seenPrompts.push(String(input));
                        const bugLogDir = app.store.getSession(88001)?.bugLogDir;
                        if (bugLogDir) {
                            await writeFile(
                                path.join(bugLogDir, 'report.md'),
                                'Lead summary line.\n\n<!-- split -->\n\nDetailed evidence body.',
                                'utf8',
                            );
                        }
                        return {
                            sessionId: 'acp-custom-1',
                            stopReason: 'end_turn',
                            text: 'Report written to report.md.',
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
        try {
            const opened = await app.sessionManager.openSession(88001, { source: 'manual' });
            assert.equal(opened.action, 'opened');
            assert.equal(
                seenPrompts[0],
                'CUSTOM_INIT Bug=88001 Title=Custom Prompt Bug\n## Custom Summary\n<!-- split -->\n## Custom Detail',
            );
            await app.router.notifyPollerOpenResult({
                action: 'opened',
                session: opened.session,
                promptResult: opened.promptResult,
                reportChange: opened.reportChange,
                reportMarkdown: opened.reportMarkdown,
            });
            const cardJson = JSON.stringify(sentCards[0]);
            assert.match(cardJson, /Lead summary line\./);
            assert.match(cardJson, /collapsible_panel/);
            assert.match(cardJson, /Detailed evidence body\./);
            assert.doesNotMatch(cardJson, /<!-- split -->/);

            // Agent-authored report.md is preserved verbatim on disk
            const onDisk = await readFile(path.join(opened.session.bugLogDir!, 'report.md'), 'utf8');
            assert.equal(onDisk, 'Lead summary line.\n\n<!-- split -->\n\nDetailed evidence body.');
        } finally {
            await app.stop();
        }
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('validateBugRcaConfig accepts claude/codex presets and custom ACP providers with explicit command', () => {
    const baseConfig = {
        zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret', productIds: [1] },
        feishu: {
            gatewayUrl: 'ws://127.0.0.1:8787/ws',
            email: 'alice@example.com',
            password: 'secret',
            defaultChatId: 'oc_group_acp',
            permissionApproval: { enabled: false },
        },
        session: {
            repoPath: '/tmp/repo',
            worktreeRootDir: '/tmp/wt',
            workspaceFilePath: '/tmp/bugs.code-workspace',
            promptTimeoutMs: 60_000,
        },
        storage: { dbPath: ':memory:' },
    };

    const claudeCfg = validateBugRcaConfig(
        { ...baseConfig, agent: { provider: 'claude', timeoutMs: 30_000 } },
        '/tmp',
    );
    assert.equal(claudeCfg.agent.provider, 'claude');
    assert.equal(claudeCfg.agent.command, undefined);

    const codexCfg = validateBugRcaConfig(
        {
            ...baseConfig,
            agent: {
                provider: 'codex',
                command: 'npx',
                args: ['-y', '@agentclientprotocol/codex-acp'],
                timeoutMs: 30_000,
            },
        },
        '/tmp',
    );
    assert.equal(codexCfg.agent.provider, 'codex');
    assert.equal(codexCfg.agent.command, 'npx');
    assert.deepEqual(codexCfg.agent.args, ['-y', '@agentclientprotocol/codex-acp']);

    const customCfg = validateBugRcaConfig(
        {
            ...baseConfig,
            agent: {
                provider: '  custom-acp  ',
                command: '  /usr/local/bin/my-acp  ',
                args: ['--stdio'],
                timeoutMs: 30_000,
            },
        },
        '/tmp',
    );
    assert.equal(customCfg.agent.provider, 'custom-acp');
    assert.equal(customCfg.agent.command, '/usr/local/bin/my-acp');
    assert.deepEqual(customCfg.agent.args, ['--stdio']);
});

test('validateBugRcaConfig rejects custom ACP providers missing command and invalid provider/command/args', () => {
    const baseConfig = {
        zentao: { baseUrl: 'https://zd.example.com', account: 'alice', password: 'secret', productIds: [1] },
        feishu: {
            gatewayUrl: 'ws://127.0.0.1:8787/ws',
            email: 'alice@example.com',
            password: 'secret',
            defaultChatId: 'oc_group_acp',
            permissionApproval: { enabled: false },
        },
        session: {
            repoPath: '/tmp/repo',
            worktreeRootDir: '/tmp/wt',
            workspaceFilePath: '/tmp/bugs.code-workspace',
            promptTimeoutMs: 60_000,
        },
        storage: { dbPath: ':memory:' },
    };

    assert.throws(
        () =>
            validateBugRcaConfig(
                { ...baseConfig, agent: { provider: 'gemini', timeoutMs: 30_000 } },
                '/tmp',
            ),
        (err: unknown) =>
            err instanceof ConfigError &&
            /agent\.command is required when using custom ACP provider 'gemini'/.test(err.message),
    );

    assert.throws(
        () =>
            validateBugRcaConfig(
                { ...baseConfig, agent: { provider: '   ', command: 'my-bin', timeoutMs: 30_000 } },
                '/tmp',
            ),
        (err: unknown) => err instanceof ConfigError && /agent\.provider/.test(err.message),
    );

    assert.throws(
        () =>
            validateBugRcaConfig(
                { ...baseConfig, agent: { provider: 'claude', command: '   ', timeoutMs: 30_000 } },
                '/tmp',
            ),
        (err: unknown) => err instanceof ConfigError && /agent\.command/.test(err.message),
    );

    assert.throws(
        () =>
            validateBugRcaConfig(
                {
                    ...baseConfig,
                    agent: { provider: 'codex', args: ['--ok', 42], timeoutMs: 30_000 },
                },
                '/tmp',
            ),
        (err: unknown) => err instanceof ConfigError && /agent\.args/.test(err.message),
    );
});
