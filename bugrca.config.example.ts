import { defineConfig } from './src/config';

/**
 * Copy this template to `bugrca.config.ts` (gitignored) and fill in your local credentials
 * and workspace paths before running `npm start` or `npm run dev`.
 */
export default defineConfig({
    zentao: {
        baseUrl: 'https://zentao.example.com',
        account: 'your-zentao-account',
        password: 'your-zentao-password',
    },
    feishu: {
        appId: 'cli_your_feishu_app_id',
        appSecret: 'your_feishu_app_secret',
        // defaultChatId: 'oc_optional_default_chat_id',
        // maxCardMarkdownLength: 4000,
    },
    session: {
        repoPath: '/path/to/your/main-git-repo',
        worktreeRootDir: '/path/to/your/worktrees',
        workspaceFilePath: '/path/to/your/bugs.code-workspace',
        // startPoint: 'origin/main',
        // promptTimeoutMs: 600_000,
    },
    agent: {
        provider: 'opencode',
        // timeoutMs: 300_000,
        // opencodePermissions: { '*': 'allow' },
    },
    storage: {
        dbPath: './data/bugrca.sqlite',
    },
    poller: {
        enabled: true,
        intervalMs: 60_000,
    },
});
