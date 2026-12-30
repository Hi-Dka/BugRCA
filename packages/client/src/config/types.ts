import { type AgentConfig } from '../agent';
import { type PromptTemplateSet, type SessionConfig } from '../session';
import { type StorageConfig } from '@bugrca/shared';

/**
 * ZenTao connection, authentication, and log materialization settings.
 */
export interface ZenTaoAppConfig {
    baseUrl: string;
    account: string;
    password: string;
    /** Required non-empty list of ZenTao product IDs managed by this BugRCA instance. */
    productIds: readonly number[];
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
 * User-supplied Markdown prompt and report template paths configured under `agent.prompts`.
 */
export interface AgentPromptsConfig {
    /** Path to the initial analysis prompt template Markdown file. */
    initial: string;
    /** Path to the report structure template Markdown file injected via `{{reportTemplate}}`. */
    reportTemplate: string;
    /** Optional path to the fallback follow-up prompt template used when `loadSession` is unavailable. */
    followup?: string | undefined;
    /** Optional path to the interrupted initial-analysis resume prompt template. */
    resumeAnalysis?: string | undefined;
    /** Optional path to the interrupted follow-up Q&A resume prompt template. */
    resumeFollowup?: string | undefined;
    /** Explicit line marker separating visible lead from collapsible detail in Feishu cards (default: `<!-- detail -->`). */
    detailSeparator?: string | undefined;
}

/**
 * Path-resolved (and optionally loaded) `agent.prompts` runtime configuration.
 */
export interface ResolvedAgentPrompts {
    paths: {
        initial: string;
        reportTemplate: string;
        followup?: string;
        resumeAnalysis?: string;
        resumeFollowup?: string;
    };
    detailSeparator: string;
    templates?: PromptTemplateSet;
}

/**
 * Agent runtime settings accepted in `bugrca.config.ts`, extending ACP `AgentConfig`
 * with user-managed prompt templates (`agent.prompts`).
 */
export interface AgentAppConfig extends Omit<AgentConfig, 'cwd'> {
    prompts?: AgentPromptsConfig | undefined;
}

/**
 * Resolved agent runtime configuration returned by {@link loadBugRcaConfig}.
 */
export interface ResolvedAgentAppConfig extends Omit<AgentConfig, 'cwd'> {
    prompts?: ResolvedAgentPrompts;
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
    agent: AgentAppConfig;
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
    agent: ResolvedAgentAppConfig;
    storage: StorageConfig & { dbPath: string };
    poller: {
        enabled: boolean;
        intervalMs: number;
        concurrency: number;
    };
}
