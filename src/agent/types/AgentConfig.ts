import { type PermissionPolicyConfig, type PermissionRequestHandler } from './PermissionTypes';

export type AgentProvider = 'opencode' | 'agy';

export type OpenCodePermissionAction = 'allow' | 'ask' | 'deny';

export type OpenCodePermissionRule =
    OpenCodePermissionAction | Readonly<Record<string, OpenCodePermissionAction>>;

export type OpenCodePermissionConfig = Readonly<Record<string, OpenCodePermissionRule>>;

export interface AgentClientInfo {
    name: string;
    version: string;
}

export interface AgentConfig {
    provider: AgentProvider;
    cwd: string;
    command?: string | undefined;
    args?: readonly string[] | undefined;
    env?: Readonly<Record<string, string | undefined>> | undefined;
    clientInfo?: AgentClientInfo | undefined;
    timeoutMs?: number | undefined;
    enforcePermissions?: boolean | undefined;
    opencodePermissions?: OpenCodePermissionConfig | undefined;
    permissionPolicy?: PermissionPolicyConfig | undefined;
    onPermissionRequest?: PermissionRequestHandler | undefined;
}

export interface ResolvedAgentConfig {
    provider: AgentProvider;
    cwd: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    clientInfo: AgentClientInfo;
    timeoutMs: number;
    enforcePermissions: boolean;
}
