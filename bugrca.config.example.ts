import { createReadOnlyExecutePermissionHandler, defineConfig } from '@bugrca/client';

/**
 * Copy this template to `bugrca.config.ts` (gitignored) and fill in your local credentials,
 * gateway account/group `defaultChatId`, workspace paths, and prompt templates before running
 * `npm start` or `npm run dev`.
 */
export default defineConfig({
    zentao: {
        baseUrl: 'https://zentao.example.com',
        account: 'your-zentao-account',
        password: 'your-zentao-password',
        productIds: [1],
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
        // Built-in ACP presets: 'opencode' (opencode acp), 'agy' (agy acp),
        // 'claude' (claude-agent-acp), 'codex' (codex-acp).
        // Override command/args as needed (e.g. npx -y @agentclientprotocol/claude-agent-acp),
        // or use any custom provider name with an explicit `command`.
        provider: 'opencode',
        // command: 'npx',
        // args: ['-y', '@agentclientprotocol/claude-agent-acp'],
        timeoutMs: 300_000,
        prompts: {
            initial: './prompts/initial.example.md',
            reportTemplate: './prompts/report-template.example.md',
            followup: './prompts/followup.example.md',
            resumeAnalysis: './prompts/resume-analysis.example.md',
            resumeFollowup: './prompts/resume-followup.example.md',
            detailSeparator: '<!-- detail -->',
        },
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
            }),
        },
        onPermissionRequest: createReadOnlyExecutePermissionHandler(),
    },
    storage: {
        dbPath: './data/bugrca.sqlite',
    },
    poller: {
        enabled: true,
        intervalMs: 60_000,
        // concurrency: 1, // Maximum number of bugs analyzed/validated concurrently per background poll cycle (default 1; set to a positive integer such as 2)
    },
});
