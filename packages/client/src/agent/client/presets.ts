import path from 'node:path';
import { AgentError } from '../errors/AgentError';
import {
    type AgentClientInfo,
    type AgentConfig,
    type BuiltinAgentProvider,
    type ResolvedAgentConfig,
} from '../types/AgentConfig';

/**
 * Default executable command and argument template for a built-in ACP agent provider.
 */
export interface ProviderPreset {
    readonly command: string;
    readonly args: readonly string[];
}

export const BUILTIN_AGENT_PRESETS: Readonly<Record<BuiltinAgentProvider, ProviderPreset>> = {
    opencode: {
        command: 'opencode',
        args: ['acp'],
    },
    agy: {
        command: 'agy',
        args: ['acp'],
    },
    claude: {
        command: 'claude-agent-acp',
        args: [],
    },
    codex: {
        command: 'codex-acp',
        args: [],
    },
};

const DEFAULT_CLIENT_INFO: AgentClientInfo = {
    name: 'BugRCA',
    version: '1.0.0',
};

/**
 * Checks whether a provider identifier matches one of the built-in ACP agent presets.
 *
 * @param provider - Agent provider identifier to test.
 * @returns `true` if `provider` is a key of `BUILTIN_AGENT_PRESETS`; otherwise `false`.
 */
export function isBuiltinAgentProvider(provider: string): provider is BuiltinAgentProvider {
    return Object.prototype.hasOwnProperty.call(BUILTIN_AGENT_PRESETS, provider);
}

/**
 * Validates that the input is a non-empty string and a valid absolute path; throws an `AgentError` of kind `validation` otherwise.
 */
export function validateAbsolutePath(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw AgentError.validation(`${fieldName} must be a non-empty string`);
    }
    if (!path.isAbsolute(value)) {
        throw AgentError.validation(`${fieldName} must be an absolute path: ${value}`);
    }
    return value;
}

/**
 * Validates and trims the raw agent provider name.
 * Throws an `AgentError` of kind `validation` if `rawProvider` is not a non-empty string.
 *
 * @param rawProvider - Unvalidated provider value from configuration.
 * @returns The trimmed non-empty provider name.
 */
function resolveProvider(rawProvider: unknown): string {
    if (typeof rawProvider !== 'string' || rawProvider.trim().length === 0) {
        throw AgentError.validation('agent.provider must be a non-empty string');
    }
    return rawProvider.trim();
}

/**
 * Resolves the agent executable command from explicit config or the matched built-in provider preset.
 * Throws an `AgentError` of kind `validation` when a custom provider omits `command` or `command` is empty.
 *
 * @param config - Raw agent configuration.
 * @param provider - Validated provider name used in error messages.
 * @param preset - Optional built-in provider preset providing a default command.
 * @returns The trimmed executable command string.
 */
function resolveCommand(
    config: AgentConfig,
    provider: string,
    preset: ProviderPreset | undefined,
): string {
    if (config.command === undefined) {
        if (preset !== undefined) {
            return preset.command;
        }
        throw AgentError.validation(
            `agent.command is required for custom ACP provider '${provider}'`,
        );
    }
    if (typeof config.command !== 'string' || config.command.trim().length === 0) {
        throw AgentError.validation('command must be a non-empty string');
    }
    return config.command.trim();
}

/**
 * Resolves the agent CLI arguments from explicit config or the matched built-in provider preset.
 * Throws an `AgentError` of kind `validation` if `config.args` is provided but is not an array of strings.
 *
 * @param config - Raw agent configuration.
 * @param preset - Optional built-in provider preset providing default arguments.
 * @returns A newly allocated array of CLI argument strings.
 */
function resolveArgs(config: AgentConfig, preset: ProviderPreset | undefined): string[] {
    if (config.args === undefined) {
        return preset !== undefined ? [...preset.args] : [];
    }
    if (!Array.isArray(config.args)) {
        throw AgentError.validation('args must be an array of strings');
    }
    for (const arg of config.args) {
        if (typeof arg !== 'string') {
            throw AgentError.validation('args must only contain strings');
        }
    }
    return [...config.args];
}

/**
 * Validates that the configured request timeout is an explicit positive finite number.
 * Throws an `AgentError` of kind `validation` if `timeoutMs` is omitted or invalid.
 *
 * @param timeoutMs - Raw timeout value in milliseconds.
 * @returns The validated timeout in milliseconds.
 */
function resolveTimeoutMs(timeoutMs: unknown): number {
    if (timeoutMs === undefined) {
        throw AgentError.validation(
            'agent.timeoutMs must be explicitly configured as a positive finite number',
        );
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw AgentError.validation('timeoutMs must be a positive finite number');
    }
    return timeoutMs;
}

/**
 * Validates and normalizes the client metadata sent during the ACP `initialize` handshake, falling back to `DEFAULT_CLIENT_INFO` when omitted.
 * Throws an `AgentError` of kind `validation` if `name` or `version` is empty.
 *
 * @param clientInfo - Optional client name and version metadata.
 * @returns A validated `AgentClientInfo` object with trimmed fields.
 */
function resolveClientInfo(clientInfo: AgentClientInfo | undefined): AgentClientInfo {
    if (clientInfo === undefined) {
        return { ...DEFAULT_CLIENT_INFO };
    }
    if (typeof clientInfo.name !== 'string' || clientInfo.name.trim().length === 0) {
        throw AgentError.validation('clientInfo.name must be a non-empty string');
    }
    if (typeof clientInfo.version !== 'string' || clientInfo.version.trim().length === 0) {
        throw AgentError.validation('clientInfo.version must be a non-empty string');
    }
    return {
        name: clientInfo.name.trim(),
        version: clientInfo.version.trim(),
    };
}

/**
 * Merges base environment variables with user-defined ones (keys whose value is `undefined` are removed).
 */
function resolveEnv(config: AgentConfig, baseEnv: NodeJS.ProcessEnv): Record<string, string> {
    const merged: Record<string, string> = {};

    for (const [key, val] of Object.entries(baseEnv)) {
        if (typeof val === 'string') {
            merged[key] = val;
        }
    }

    if (config.env) {
        for (const [key, val] of Object.entries(config.env)) {
            if (val === undefined) {
                delete merged[key];
            } else {
                merged[key] = val;
            }
        }
    }

    return merged;
}

/**
 * Validates and resolves an `AgentConfig`, filling in the built-in provider preset or the custom ACP command, arguments, environment variables, client info, and timeouts.
 */
export function resolveAgentConfig(
    config: AgentConfig,
    baseEnv: NodeJS.ProcessEnv = process.env,
): ResolvedAgentConfig {
    if (!config || typeof config !== 'object') {
        throw AgentError.validation('AgentConfig must be an object');
    }

    const provider = resolveProvider((config as { provider?: unknown }).provider);
    const preset = isBuiltinAgentProvider(provider) ? BUILTIN_AGENT_PRESETS[provider] : undefined;
    const cwd = validateAbsolutePath(config.cwd, 'cwd');
    const command = resolveCommand(config, provider, preset);
    const args = resolveArgs(config, preset);
    const timeoutMs = resolveTimeoutMs(config.timeoutMs);
    const clientInfo = resolveClientInfo(config.clientInfo);
    const env = resolveEnv(config, baseEnv);

    return {
        provider,
        cwd,
        command,
        args,
        env,
        clientInfo,
        timeoutMs,
    };
}
