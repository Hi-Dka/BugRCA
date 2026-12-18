import { type AgentConfig } from '../agent';
import { type SessionConfig } from '../session';
import { type StorageConfig } from '../storage';

/**
 * ZenTao connection, authentication, and log materialization settings.
 */
export interface ZenTaoAppConfig {
    baseUrl: string;
    account: string;
    password: string;
    productConcurrency?: number | undefined;
}

/**
 * Interactive Feishu card permission approval settings for non-whitelisted agent actions.
 */
export interface FeishuPermissionApprovalConfig {
    /** Whether non-whitelisted tool permission requests ask the user via Feishu cards (default: true). */
    enabled?: boolean | undefined;
    /** Explicit timeout in milliseconds before an unanswered approval card fails closed (required unless `enabled` is `false`). */
    timeoutMs?: number | undefined;
}

/**
 * Gateway-only Feishu proxy transport, routing, and card rendering settings for BugRCA clients.
 */
export interface FeishuAppConfig {
    /** WebSocket URL of the BugRCA Feishu proxy gateway (`ws://...` or `wss://...`). */
    gatewayUrl: string;
    /** Registered gateway account email. */
    email: string;
    /** Registered gateway account password. */
    password: string;
    /** Primary bound Feishu group `chat_id` (`oc_xxx`) for this BugRCA instance. */
    defaultChatId: string;
    /** Optional list of bound group `chat_id` values handled by this client (defaults to `[defaultChatId]`). */
    allowedChatIds?: readonly string[] | undefined;
    /** Optional bot `open_id` override (automatically populated by gateway `auth_ok`). */
    botOpenId?: string | undefined;
    reconnectDelayMs?: number | undefined;
    maxReconnectDelayMs?: number | undefined;
    heartbeatIntervalMs?: number | undefined;
    heartbeatTimeoutMs?: number | undefined;
    maxCardMarkdownLength?: number | undefined;
    permissionApproval?: FeishuPermissionApprovalConfig | undefined;
    /** Optional allowlist of Feishu `user_id` values permitted to invoke commands and card actions. */
    allowedUserIds?: readonly string[] | undefined;
    /** Optional allowlist of Feishu `open_id` values permitted to invoke commands and card actions. */
    allowedOpenIds?: readonly string[] | undefined;
}

/**
 * Git worktree, `.code-workspace`, and session execution settings.
 */
export interface SessionAppConfig {
    repoPath: string;
    worktreeRootDir: string;
    workspaceFilePath: string;
    startPoint?: string | undefined;
    promptTimeoutMs: number;
    formatBranchName?: SessionConfig['formatBranchName'];
    formatWorktreeDirName?: SessionConfig['formatWorktreeDirName'];
    buildInitialPrompt?: SessionConfig['buildInitialPrompt'];
    buildFallbackPrompt?: SessionConfig['buildFallbackPrompt'];
    mcpServers?: SessionConfig['mcpServers'];
}

/**
 * Background ZenTao `assigntome` synchronization loop settings.
 */
export interface PollerConfig {
    enabled?: boolean | undefined;
    intervalMs?: number | undefined;
    /** Max concurrent bug analysis/verification runs per poller sync cycle (default: 1). */
    concurrency?: number | undefined;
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
        concurrency: number;
    };
}
