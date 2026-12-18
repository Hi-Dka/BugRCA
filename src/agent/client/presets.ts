import path from 'node:path';
import { AgentError } from '../errors/AgentError';
import {
    type AgentClientInfo,
    type AgentConfig,
    type AgentProvider,
    type OpenCodePermissionConfig,
    type ResolvedAgentConfig,
} from '../types/AgentConfig';

interface ProviderPreset {
    readonly command: string;
    readonly args: readonly string[];
}

const PROVIDER_PRESETS: Record<AgentProvider, ProviderPreset> = {
    opencode: {
        command: 'opencode',
        args: ['acp'],
    },
    agy: {
        command: 'agy',
        args: ['acp'],
    },
};

const DEFAULT_CLIENT_INFO: AgentClientInfo = {
    name: 'BugRCA',
    version: '1.0.0',
};

const DEFAULT_OPENCODE_PERMISSIONS: OpenCodePermissionConfig = {
    '*': 'ask',
};

/**
 * 校验输入值是否为非空字符串且为合法的绝对路径，校验失败抛出 `AgentError`（`validation` 分类）。
 *
 * @param value - 待校验的未知类型路径值。
 * @param fieldName - 字段名称，用于在报错信息中指明出错的配置项。
 * @returns 通过校验的原绝对路径字符串。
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
 * 解析启动 Agent 子进程的可执行命令；未显式配置时回退为对应 Provider 的默认预设命令。
 *
 * @param config - 外部传入的原始 `AgentConfig` 配置。
 * @param preset - 当前 `provider` 对应的默认命令与参数预设。
 * @returns 去除首尾空白后的非空命令字符串。
 */
function resolveCommand(config: AgentConfig, preset: ProviderPreset): string {
    if (config.command === undefined) {
        return preset.command;
    }
    const trimmed = config.command.trim();
    if (trimmed.length === 0) {
        throw AgentError.validation('command must be a non-empty string');
    }
    return trimmed;
}

/**
 * 解析启动 Agent 子进程的命令行参数列表；未指定时复制预设参数，指定时校验所有元素均为字符串。
 *
 * @param config - 外部传入的原始 `AgentConfig` 配置。
 * @param preset - 当前 `provider` 对应的默认命令与参数预设。
 * @returns 拷贝后的命令行参数字符串数组。
 */
function resolveArgs(config: AgentConfig, preset: ProviderPreset): string[] {
    if (config.args === undefined) {
        return [...preset.args];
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
 * 解析并校验请求超时时间（毫秒）；必须显式配置为有限正数，未配置时直接抛出校验错误。
 *
 * @param timeoutMs - 显式配置的超时毫秒数。
 * @returns 校验后生效的超时毫秒数。
 */
function resolveTimeoutMs(timeoutMs: unknown): number {
    if (timeoutMs === undefined) {
        throw AgentError.validation('agent.timeoutMs must be explicitly configured as a positive finite number');
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw AgentError.validation('timeoutMs must be a positive finite number');
    }
    return timeoutMs;
}

/**
 * 解析并校验客户端身份信息（`name` 和 `version`）；未提供时返回默认信息拷贝。
 *
 * @param clientInfo - 可选的客户端名称与版本对象。
 * @returns 去除首尾空白后的标准 `AgentClientInfo` 对象。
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
 * 合并基础环境变量与用户自定义环境变量（值为 `undefined` 的字段会被删除）。
 * 当目标为 `opencode`、启用权限约束且调用方未自行提供 `OPENCODE_CONFIG_CONTENT` 时，自动注入权限规则环境变量。
 *
 * @param config - 原始 `AgentConfig` 配置。
 * @param enforcePermissions - 是否启用权限强制约束（控制是否注入 `OPENCODE_CONFIG_CONTENT`）。
 * @param baseEnv - 基础环境变量对象（通常为 `process.env`）。
 * @returns 合并后的纯字符串键值环境变量对象，供子进程启动使用。
 */
function resolveEnv(
    config: AgentConfig,
    enforcePermissions: boolean,
    baseEnv: NodeJS.ProcessEnv,
): Record<string, string> {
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

    const callerProvidedOpenCodeConfig =
        config.env !== undefined &&
        Object.prototype.hasOwnProperty.call(config.env, 'OPENCODE_CONFIG_CONTENT') &&
        config.env['OPENCODE_CONFIG_CONTENT'] !== undefined;

    if (config.provider === 'opencode' && enforcePermissions && !callerProvidedOpenCodeConfig) {
        const permissionRules = config.opencodePermissions ?? DEFAULT_OPENCODE_PERMISSIONS;
        merged['OPENCODE_CONFIG_CONTENT'] = JSON.stringify({
            permission: permissionRules,
        });
    }

    return merged;
}

/**
 * 校验并解析 `AgentConfig`，补全各 Provider 默认命令、参数、环境变量、客户端信息及超时配置。
 *
 * @param config - 用户传入的 Agent 配置对象（需包含 `provider` 与绝对路径 `cwd`）。
 * @param baseEnv - 可选的基础环境变量来源，默认使用当前进程的 `process.env`。
 * @returns 可直接用于启动子进程与初始化协议的 `ResolvedAgentConfig` 对象。
 */
export function resolveAgentConfig(
    config: AgentConfig,
    baseEnv: NodeJS.ProcessEnv = process.env,
): ResolvedAgentConfig {
    if (!config || typeof config !== 'object') {
        throw AgentError.validation('AgentConfig must be an object');
    }

    if (config.provider !== 'opencode' && config.provider !== 'agy') {
        throw AgentError.validation(
            `Unsupported ACP provider: ${String((config as { provider?: unknown }).provider)}`,
        );
    }

    const preset = PROVIDER_PRESETS[config.provider];
    const cwd = validateAbsolutePath(config.cwd, 'cwd');
    const command = resolveCommand(config, preset);
    const args = resolveArgs(config, preset);
    const timeoutMs = resolveTimeoutMs(config.timeoutMs);
    const clientInfo = resolveClientInfo(config.clientInfo);
    const enforcePermissions = config.enforcePermissions ?? true;
    const env = resolveEnv(config, enforcePermissions, baseEnv);

    return {
        provider: config.provider,
        cwd,
        command,
        args,
        env,
        clientInfo,
        timeoutMs,
        enforcePermissions,
    };
}
