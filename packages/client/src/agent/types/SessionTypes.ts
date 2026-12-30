import {
    type AgentCapabilities,
    type ContentBlock,
    type Implementation,
    type InitializeResponse,
    type McpServer,
    type PromptResponse,
    type SessionConfigOption,
    type SessionModeState,
    type SessionNotification,
    type SessionUpdate,
    type StopReason,
} from '@agentclientprotocol/sdk';

export type {
    AgentCapabilities,
    ContentBlock,
    Implementation,
    InitializeResponse,
    McpServer,
    PromptResponse,
    SessionConfigOption,
    SessionModeState,
    SessionNotification,
    SessionUpdate,
    StopReason,
};

/**
 * Options for creating a new ACP agent session via `AgentClient.newSession`.
 */
export interface CreateSessionOptions {
    cwd?: string | undefined;
    additionalDirectories?: readonly string[] | undefined;
    mcpServers?: readonly McpServer[] | undefined;
    timeoutMs?: number | undefined;
}

/**
 * Options for loading an existing ACP agent session by `sessionId` via `AgentClient.loadSession`.
 */
export interface LoadSessionOptions {
    sessionId: string;
    cwd?: string | undefined;
    additionalDirectories?: readonly string[] | undefined;
    mcpServers?: readonly McpServer[] | undefined;
    timeoutMs?: number | undefined;
}

/**
 * Per-turn execution controls for `AgentSession.prompt`, supporting request timeout and external abort cancellation.
 */
export interface PromptOptions {
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
}

/**
 * Aggregated result of a completed `AgentSession.prompt` turn, including stop reason, concatenated text and thoughts, update stream, and raw ACP response.
 */
export interface PromptResult {
    sessionId: string;
    stopReason: StopReason;
    text: string;
    thoughts: string;
    updates: SessionUpdate[];
    response: PromptResponse;
}

export type SessionUpdateHandler = (notification: SessionNotification) => void | Promise<void>;
