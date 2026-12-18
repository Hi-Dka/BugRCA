import { createReadOnlyExecutePermissionHandler } from './src/agent';
import { defineConfig } from './src/config';

/**
 * Copy this template to `bugrca.config.ts` (gitignored) and fill in your local credentials,
 * gateway account/group `defaultChatId`, and workspace paths before running `npm start` or `npm run dev`.
 */
export default defineConfig({
    zentao: {
        baseUrl: 'https://zentao.example.com',
        account: 'your-zentao-account',
        password: 'your-zentao-password',
    },
    feishu: {
        gatewayUrl: 'ws://127.0.0.1:23400/ws',
        email: 'hidka@hidka.com',
        password: 'lU3CN-A0t9Z9',
        defaultChatId: 'oc_5fdf24cfec0916e6ead6b9cd46719559',
        // allowedChatIds: ['oc_your_claimed_group_chat_id'],
        // maxCardMarkdownLength: 4000,
        permissionApproval: { enabled: true, timeoutMs: 180_000 },
        // allowedUserIds: ['your_feishu_user_id'],
        // allowedOpenIds: ['ou_optional_open_id'],
    },
    session: {
        repoPath: '/path/to/your/main-git-repo',
        worktreeRootDir: '/path/to/your/worktrees',
        workspaceFilePath: '/path/to/your/bugs.code-workspace',
        // startPoint: 'origin/main',
        promptTimeoutMs: 600_000,
        // mcpServers: [],
    },
    agent: {
        provider: 'opencode',
        timeoutMs: 300_000,
        env: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
                model: 'bicv_api/deepseek-flash',
                permission: {
                    read: 'allow',
                    glob: 'allow',
                    grep: 'allow',
                    list: 'allow',
                    skill: 'allow',
                    edit: 'deny',
                    write: 'deny',
                    bash: 'ask',
                },
                // instructions: ['/abs/path/to/BugRCA/prompts/bug-rca-instructions.md'],
                // skills: ['/abs/path/to/BugRCA/prompts/skills'],
            }),
        },
        // opencodePermissions: {
        //     read: 'allow',
        //     glob: 'allow',
        //     grep: 'allow',
        //     list: 'allow',
        //     edit: 'deny',
        //     write: 'deny',
        //     bash: 'ask',
        // },
        onPermissionRequest: createReadOnlyExecutePermissionHandler(),
    },
    storage: {
        dbPath: './data/bugrca.sqlite',
    },
    poller: {
        enabled: true,
        intervalMs: 60_000,
        // concurrency: 1, // 每轮后台轮询同时分析/校验的最大 Bug 并发数（默认 1，可改为 2 等正整数）
    },
});
