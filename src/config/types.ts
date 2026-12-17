import { type AgentConfig } from '../agent';
import { type NotificationConfig } from '../notification';
import { type SessionConfig } from '../session';
import { type StorageConfig } from '../storage';

/**
 * ZenTao connection, authentication, and log materialization settings.
 */
export interface ZenTaoAppConfig {
    baseUrl: string;
    account: string;
    password: string;
}

/**
 * Feishu bot transport and card rendering settings.
 */
export interface FeishuAppConfig extends NotificationConfig {
    maxCardMarkdownLength?: number | undefined;
}

/**
 * Git worktree, `.code-workspace`, and session execution settings.
 */
export interface SessionAppConfig {
    repoPath: string;
    worktreeRootDir: string;
    workspaceFilePath: string;
    startPoint?: string | undefined;
    promptTimeoutMs?: number | undefined;
    formatBranchName?: SessionConfig['formatBranchName'];
    formatWorktreeDirName?: SessionConfig['formatWorktreeDirName'];
    buildInitialPrompt?: SessionConfig['buildInitialPrompt'];
    buildFallbackPrompt?: SessionConfig['buildFallbackPrompt'];
}

/**
 * Background ZenTao `assigntome` synchronization loop settings.
 */
export interface PollerConfig {
    enabled?: boolean | undefined;
    intervalMs?: number | undefined;
}

/**
 * Top-level TypeScript configuration contract accepted by `defineConfig(...)` in `bugrca.config.ts`.
 */
export interface BugRcaConfig {
    zentao: ZenTaoAppConfig;
    feishu: FeishuAppConfig;
    session: SessionAppConfig;
    agent: Omit<AgentConfig, 'cwd'>;
    storage?: StorageConfig | undefined;
    poller?: PollerConfig | undefined;
}

/**
 * Validated, path-resolved runtime configuration returned by {@link loadBugRcaConfig}.
 */
export interface ResolvedBugRcaConfig {
    configPath: string;
    zentao: ZenTaoAppConfig;
    feishu: FeishuAppConfig;
    session: SessionAppConfig;
    agent: Omit<AgentConfig, 'cwd'>;
    storage: StorageConfig & { dbPath: string };
    poller: {
        enabled: boolean;
        intervalMs: number;
    };
}
