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

export interface CreateSessionOptions {
    cwd?: string | undefined;
    additionalDirectories?: readonly string[] | undefined;
    mcpServers?: readonly McpServer[] | undefined;
    timeoutMs?: number | undefined;
}

export interface LoadSessionOptions {
    sessionId: string;
    cwd?: string | undefined;
    additionalDirectories?: readonly string[] | undefined;
    mcpServers?: readonly McpServer[] | undefined;
    timeoutMs?: number | undefined;
}

export interface PromptOptions {
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
}

export interface PromptResult {
    sessionId: string;
    stopReason: StopReason;
    text: string;
    thoughts: string;
    updates: SessionUpdate[];
    response: PromptResponse;
}

export type SessionUpdateHandler = (notification: SessionNotification) => void | Promise<void>;
