import {
    type AgentCapabilities,
    type AgentConfig,
    type ContentBlock,
    type CreateSessionOptions,
    type InitializeResponse,
    type LoadSessionOptions,
    type McpServer,
    type PermissionRequestHandler,
    type PromptOptions,
    type PromptResult,
} from '../../agent';
import {
    type BugId,
    type DownloadDingTalkFileOptions,
    type DownloadDingTalkFileResult,
    type DownloadFileOptions,
    type DownloadFileResult,
    type ProductId,
    type ZenTaoBugDetailData,
    type ZenTaoBugListItem,
} from '../../zentao';
import {
    type BugLogDingTalkQrHandler,
    type BugLogMaterializationResult,
    type ReportFileChange,
} from '../buglog';
import { type PromptTemplateSet } from '../prompts';
import { type BugSessionStore } from '../store/BugSessionStore';

/**
 * Lifecycle status of a single-bug session stored in `bug_sessions`.
 */
export type BugSessionStatus =
    | 'analyzing'
    | 'active'
    | 'force'
    | 'closed'
    | 'force_closed'
    | 'failed';

/**
 * Origin that triggered opening or reopening a bug session.
 */
export type SessionTriggerSource = 'poller' | 'feishu' | 'manual';

/**
 * Persisted state record for a single bug window in `bug_sessions`.
 */
export interface BugSessionRecord {
    bugId: BugId;
    title: string;
    status: BugSessionStatus;
    triggerSource: SessionTriggerSource;
    trackAssigntome: boolean;
    zentaoStatus?: string;
    assignedTo?: string;
    provider: AgentConfig['provider'];
    agentSessionId?: string;
    branchName?: string;
    worktreePath?: string;
    bugLogDir?: string;
    summary?: string;
    initialStopReason?: string;
    errorMessage?: string;
    createdAt: string;
    updatedAt: string;
    closedAt?: string;
}

/**
 * Persisted Feishu message/thread binding pointing to a bug session.
 */
export interface FeishuBindingRecord {
    messageId: string;
    rootId?: string;
    threadId?: string;
    chatId: string;
    chatType: string;
    bugId: BugId;
    createdAt: string;
}

/**
 * Input payload for inserting or updating a record in `feishu_bindings`.
 */
export interface CreateFeishuBindingInput {
    messageId: string;
    rootId?: string | undefined;
    threadId?: string | undefined;
    chatId: string;
    chatType: string;
    bugId: BugId | number;
}

/**
 * Minimal ZenTao client contract required by `SessionManager`.
 */
export interface SessionZenTaoClient {
    getAllBugs(options?: { signal?: AbortSignal | undefined }): Promise<ZenTaoBugListItem[]>;
    getBugDetail(
        bugId: BugId,
        options?: { signal?: AbortSignal | undefined },
    ): Promise<ZenTaoBugDetailData>;
    downloadFile(
        url: string,
        destPath: string,
        options?: DownloadFileOptions,
    ): Promise<DownloadFileResult>;
    downloadDingTalkFile?(
        options: DownloadDingTalkFileOptions,
    ): Promise<DownloadDingTalkFileResult>;
}

/**
 * Minimal ACP session contract consumed by `SessionManager`.
 */
export interface SessionAgentSession {
    readonly sessionId: string;
    prompt(
        input: string | ContentBlock | readonly ContentBlock[],
        options?: PromptOptions,
    ): Promise<PromptResult>;
}

/**
 * Minimal ACP client contract consumed by `SessionManager`.
 */
export interface SessionAgentClient {
    connect(): Promise<InitializeResponse>;
    getCapabilities(): AgentCapabilities | undefined;
    newSession(options?: CreateSessionOptions): Promise<SessionAgentSession>;
    loadSession(options: LoadSessionOptions): Promise<SessionAgentSession>;
    close(): Promise<void>;
}

/**
 * Context passed to custom initial prompt builders.
 */
export interface InitialPromptContext {
    bugId: BugId;
    detail: ZenTaoBugDetailData;
    worktreePath: string;
    bugLogDir: string;
    downloadedFiles: readonly string[];
    bugLog?: BugLogMaterializationResult | undefined;
}

/**
 * Context passed to custom fallback prompt builders when `loadSession` is unavailable.
 */
export interface FallbackPromptContext {
    session: BugSessionRecord;
    userPrompt: string;
}

/**
 * Target Feishu message/chat context used for interactive replies or permission prompts.
 */
export interface FeishuReplyTarget {
    messageId?: string | undefined;
    chatId?: string | undefined;
}

/**
 * Per-turn context passed to {@link SessionConfig.createPermissionRequestHandler}.
 */
export interface PermissionApprovalContext {
    bugId: BugId;
    bugTitle?: string | undefined;
    replyTarget?: FeishuReplyTarget | undefined;
    signal?: AbortSignal | undefined;
    allowedReportPaths?: readonly string[] | undefined;
    allowExistingReportUpdate?: boolean | undefined;
}

/**
 * Configuration for constructing {@link SessionManager}.
 */
export interface SessionConfig {
    /** Absolute path to the main Git repository (foreground checkout remains untouched). */
    repoPath: string;
    /** Absolute root directory under which per-bug worktree folders are created. */
    worktreeRootDir: string;
    /** Absolute path to the VS Code `.code-workspace` file kept in sync with active worktrees. */
    workspaceFilePath: string;
    /** Optional base Git ref (e.g. `'origin/main'`) for creating/resetting bug branches. */
    startPoint?: string | undefined;
    /** Base ACP agent configuration (`cwd` is injected per bug worktree). */
    agent: Omit<AgentConfig, 'cwd'>;
    /** ZenTao client used for bug detail retrieval, attachment download, and diff-sync. */
    zentao: SessionZenTaoClient;
    /** Persistent SQLite session store. */
    store: BugSessionStore;
    /** Optional factory for creating `AgentClient` instances (defaults to `new AgentClient(...)`). */
    agentClientFactory?: ((cwd: string, config: Omit<AgentConfig, 'cwd'>) => SessionAgentClient) | undefined;
    /** Optional per-turn permission handler factory (overrides `agent.onPermissionRequest` when returned). */
    createPermissionRequestHandler?:
        | ((context: PermissionApprovalContext) => PermissionRequestHandler | undefined)
        | undefined;
    /** Optional explicit allowlist of ZenTao product IDs permitted for opening/forcing sessions. */
    allowedProductIds?: readonly (ProductId | number)[] | undefined;
    /** Optional user-supplied Markdown prompt and report templates from `agent.prompts`. */
    promptTemplates?: PromptTemplateSet | undefined;
    /** Optional builder for the first RCA prompt sent when opening a session. */
    buildInitialPrompt?: ((context: InitialPromptContext) => string) | undefined;
    /** Optional builder when falling back from `loadSession` to `newSession`. */
    buildFallbackPrompt?: ((context: FallbackPromptContext) => string) | undefined;
    /** Optional branch name generator (defaults to `rca/bug-<bugId>`). */
    formatBranchName?: ((bugId: BugId) => string) | undefined;
    /** Optional worktree folder name generator under `worktreeRootDir` (defaults to `bug-<bugId>`). */
    formatWorktreeDirName?: ((bugId: BugId) => string) | undefined;
    /** Optional clock provider (mainly for deterministic testing). */
    now?: (() => Date) | undefined;
    /** Explicit prompt turn timeout in milliseconds. */
    promptTimeoutMs: number;
    /** Optional ACP MCP servers forwarded to `newSession` and `loadSession`. */
    mcpServers?: readonly McpServer[] | undefined;
    /** Optional Playwright `storageState` JSON path for persisting DingTalk Drive login sessions. */
    dingtalkStorageStatePath?: string | undefined;
    /** Optional callback invoked when a DingTalk Drive download requires QR scan authentication. */
    onDingTalkQrCode?: BugLogDingTalkQrHandler | undefined;
}

/**
 * Execution mode when opening a bug session via `SessionManager.openSession`.
 */
export type OpenSessionMode = 'normal' | 'force';

/**
 * Options for opening or ensuring a single-bug session via `SessionManager.openSession`.
 */
export interface OpenSessionOptions {
    source?: SessionTriggerSource | undefined;
    mode?: OpenSessionMode | undefined;
    skipIfZenTaoTerminal?: boolean | undefined;
    trackAssigntome?: boolean | undefined;
    startPoint?: string | undefined;
    initialPrompt?: string | undefined;
    replyTarget?: FeishuReplyTarget | undefined;
    onClaimed?: ((session: BugSessionRecord) => void) | undefined;
    signal?: AbortSignal | undefined;
}

/**
 * Outcome returned by `SessionManager.openSession` when a session record was claimed,
 * promoted, or reused.
 */
export type ActiveOpenSessionResult =
    | {
          action: 'opened' | 'reopened' | 'promoted';
          session: BugSessionRecord;
          promptResult?: PromptResult;
          reportChange?: ReportFileChange;
          reportMarkdown?: string;
      }
    | {
          action: 'reused';
          session: BugSessionRecord;
      };

/**
 * Outcome returned by `SessionManager.openSession`.
 */
export type OpenSessionResult =
    | ActiveOpenSessionResult
    | {
          action: 'skipped_terminal';
          bugId: BugId;
          zentaoDetail: ZenTaoBugDetailData;
      };

/**
 * Outcome emitted to proactive poller notifications when a bug session is newly opened or reopened.
 */
export interface PollerOpenNotificationOutcome {
    action: 'opened' | 'reopened';
    session: BugSessionRecord;
    promptResult?: PromptResult | undefined;
    reportChange?: ReportFileChange | undefined;
    reportMarkdown?: string | undefined;
}

export type PromptSessionMode = 'follow_up' | 'resume_analysis' | 'resume_followup';

/**
 * Options for sending a follow-up prompt via `SessionManager.promptSession`.
 */
export interface PromptSessionOptions {
    mode?: PromptSessionMode | undefined;
    timeoutMs?: number | undefined;
    replyTarget?: FeishuReplyTarget | undefined;
    signal?: AbortSignal | undefined;
}

/**
 * Outcome returned by `SessionManager.promptSession`.
 */
export interface PromptSessionResult {
    session: BugSessionRecord;
    promptResult: PromptResult;
    resumedVia: 'loadSession' | 'newSessionFallback';
    mode: PromptSessionMode;
    reportChange?: ReportFileChange;
    reportMarkdown?: string;
}

/**
 * Options for closing a bug session via `SessionManager.closeSession`.
 */
export interface CloseSessionOptions {
    mode?: 'closed' | 'force_closed' | undefined;
    abortInFlight?: boolean | undefined;
    zentaoStatus?: string | undefined;
    assignedTo?: string | undefined;
}

/**
 * Outcome returned by `SessionManager.closeSession` or `SessionManager.forceCloseSession`.
 */
export interface CloseSessionResult {
    closed: boolean;
    abortedInFlight?: boolean;
    session?: BugSessionRecord;
}

/**
 * Per-bug error captured during `SessionManager.syncWithZenTao`.
 */
export interface SyncErrorItem {
    bugId: BugId;
    phase: 'open' | 'verify' | 'close';
    message: string;
}

/**
 * Summary returned by `SessionManager.syncWithZenTao`.
 */
export interface SyncResult {
    opened: BugId[];
    reopened: BugId[];
    skippedActive: BugId[];
    closed: BugId[];
    keptManual: BugId[];
    errors: SyncErrorItem[];
}
