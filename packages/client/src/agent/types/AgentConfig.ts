import { type PermissionPolicyConfig, type PermissionRequestHandler } from './PermissionTypes';

export type BuiltinAgentProvider = 'opencode' | 'agy' | 'claude' | 'codex';

export type AgentProvider = BuiltinAgentProvider | (string & {});

/**
 * Client identity metadata (name and version) sent to the ACP agent during the `initialize` handshake.
 */
export interface AgentClientInfo {
    name: string;
    version: string;
}

/**
 * User-provided configuration for launching and connecting an `AgentClient` to an ACP agent provider.
 */
export interface AgentConfig {
    provider: AgentProvider;
    cwd: string;
    command?: string | undefined;
    args?: readonly string[] | undefined;
    env?: Readonly<Record<string, string | undefined>> | undefined;
    clientInfo?: AgentClientInfo | undefined;
    timeoutMs: number;
    permissionPolicy?: PermissionPolicyConfig | undefined;
    onPermissionRequest?: PermissionRequestHandler | undefined;
}

/**
 * Fully validated and default-populated agent configuration used internally to spawn and communicate with an ACP agent.
 */
export interface ResolvedAgentConfig {
    provider: AgentProvider;
    cwd: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    clientInfo: AgentClientInfo;
    timeoutMs: number;
}
