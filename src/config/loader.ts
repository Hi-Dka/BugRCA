import { access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../utils';
import { type BugRcaConfig, type ResolvedBugRcaConfig } from './types';

const DEFAULT_CONFIG_FILENAME = 'bugrca.config.ts';
const DEFAULT_POLLER_INTERVAL_MS = 60_000;
const DEFAULT_POLLER_CONCURRENCY = 1;

/**
 * Error raised when locating, importing, or validating a `bugrca.config.ts` file fails.
 */
export class ConfigError extends Error {
    constructor(
        message: string,
        public readonly configPath?: string,
        rawError?: unknown,
    ) {
        super(message, rawError !== undefined ? { cause: rawError } : undefined);
        this.name = 'ConfigError';
    }
}

/**
 * Identity helper providing full TypeScript autocompletion and type-checking inside `bugrca.config.ts`.
 */
export function defineConfig(config: BugRcaConfig): BugRcaConfig {
    return config;
}

function assertNonEmptyString(value: unknown, fieldPath: string, configPath?: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new ConfigError(`${fieldPath} must be a non-empty string`, configPath);
    }
    return value.trim();
}

function assertPasswordString(value: unknown, fieldPath: string, configPath?: string): string {
    if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0) {
        throw new ConfigError(`${fieldPath} must be a non-empty string`, configPath);
    }
    return value;
}

function assertWebSocketUrl(value: unknown, fieldPath: string, configPath?: string): string {
    const raw = assertNonEmptyString(value, fieldPath, configPath);
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch (err) {
        throw new ConfigError(`${fieldPath} must be a valid ws:// or wss:// URL`, configPath, err);
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        throw new ConfigError(`${fieldPath} must use ws:// or wss:// protocol`, configPath);
    }
    return raw;
}

function assertOptionalNonEmptyString(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    return assertNonEmptyString(value, fieldPath, configPath);
}

function assertOptionalNonEmptyStringArray(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): string[] | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value)) {
        throw new ConfigError(`${fieldPath} must be an array of non-empty strings`, configPath);
    }
    const normalized: string[] = [];
    for (let i = 0; i < value.length; i++) {
        normalized.push(assertNonEmptyString(value[i], `${fieldPath}[${i}]`, configPath));
    }
    return normalized;
}

function assertOptionalPositiveNumber(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new ConfigError(`${fieldPath} must be a positive finite number`, configPath);
    }
    return value;
}

function assertRequiredPositiveNumber(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): number {
    if (value === undefined) {
        throw new ConfigError(`${fieldPath} must be explicitly configured`, configPath);
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new ConfigError(`${fieldPath} must be a positive finite number`, configPath);
    }
    return value;
}

function assertOptionalPositiveInteger(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        throw new ConfigError(`${fieldPath} must be a positive integer`, configPath);
    }
    return value;
}

function resolveFromConfigDir(rawPath: string, configDir: string): string {
    if (path.isAbsolute(rawPath)) {
        return path.resolve(rawPath);
    }
    return path.resolve(configDir, rawPath);
}

/**
 * Resolves the target TypeScript config file path from explicit argument, `BUGRCA_CONFIG`,
 * or `<cwd>/bugrca.config.ts`.
 */
export function resolveConfigPath(configPath?: string, cwd: string = process.cwd()): string {
    const candidate = configPath?.trim() || process.env['BUGRCA_CONFIG']?.trim();
    if (candidate && candidate.length > 0) {
        return path.resolve(cwd, candidate);
    }
    return path.resolve(cwd, DEFAULT_CONFIG_FILENAME);
}

/**
 * Validates raw config input and resolves relative filesystem paths against `configDir`.
 */
export function validateBugRcaConfig(
    raw: unknown,
    configDir: string,
    configPath = '<inline>',
): ResolvedBugRcaConfig {
    if (!isRecord(raw)) {
        throw new ConfigError('Configuration export must be an object', configPath);
    }

    const rawZenTao = raw['zentao'];
    if (!isRecord(rawZenTao)) {
        throw new ConfigError('config.zentao must be an object', configPath);
    }
    const zentaoBaseUrl = assertNonEmptyString(rawZenTao['baseUrl'], 'zentao.baseUrl', configPath);
    const zentaoAccount = assertNonEmptyString(rawZenTao['account'], 'zentao.account', configPath);
    const zentaoPassword = assertNonEmptyString(
        rawZenTao['password'],
        'zentao.password',
        configPath,
    );
    const zentaoProductConcurrency = assertOptionalPositiveInteger(
        rawZenTao['productConcurrency'],
        'zentao.productConcurrency',
        configPath,
    );

    const rawFeishu = raw['feishu'];
    if (!isRecord(rawFeishu)) {
        throw new ConfigError('config.feishu must be an object', configPath);
    }
    const gatewayUrl = assertWebSocketUrl(rawFeishu['gatewayUrl'], 'feishu.gatewayUrl', configPath);
    const feishuEmail = assertNonEmptyString(rawFeishu['email'], 'feishu.email', configPath);
    const feishuPassword = assertPasswordString(
        rawFeishu['password'],
        'feishu.password',
        configPath,
    );
    const feishuDefaultChatId = assertNonEmptyString(
        rawFeishu['defaultChatId'],
        'feishu.defaultChatId',
        configPath,
    );
    const allowedChatIds = assertOptionalNonEmptyStringArray(
        rawFeishu['allowedChatIds'],
        'feishu.allowedChatIds',
        configPath,
    );
    if (allowedChatIds !== undefined && allowedChatIds.length === 0) {
        throw new ConfigError(
            'feishu.allowedChatIds must contain at least one chatId when provided',
            configPath,
        );
    }
    const botOpenId = assertOptionalNonEmptyString(
        rawFeishu['botOpenId'],
        'feishu.botOpenId',
        configPath,
    );
    const reconnectDelayMs = assertOptionalPositiveNumber(
        rawFeishu['reconnectDelayMs'],
        'feishu.reconnectDelayMs',
        configPath,
    );
    const maxReconnectDelayMs = assertOptionalPositiveNumber(
        rawFeishu['maxReconnectDelayMs'],
        'feishu.maxReconnectDelayMs',
        configPath,
    );
    const heartbeatIntervalMs = assertOptionalPositiveNumber(
        rawFeishu['heartbeatIntervalMs'],
        'feishu.heartbeatIntervalMs',
        configPath,
    );
    const heartbeatTimeoutMs = assertOptionalPositiveNumber(
        rawFeishu['heartbeatTimeoutMs'],
        'feishu.heartbeatTimeoutMs',
        configPath,
    );
    const maxCardMarkdownLength = assertOptionalPositiveNumber(
        rawFeishu['maxCardMarkdownLength'],
        'feishu.maxCardMarkdownLength',
        configPath,
    );
    const allowedUserIds = assertOptionalNonEmptyStringArray(
        rawFeishu['allowedUserIds'],
        'feishu.allowedUserIds',
        configPath,
    );
    const allowedOpenIds = assertOptionalNonEmptyStringArray(
        rawFeishu['allowedOpenIds'],
        'feishu.allowedOpenIds',
        configPath,
    );
    const rawPermissionApproval = rawFeishu['permissionApproval'];
    if (rawPermissionApproval !== undefined && !isRecord(rawPermissionApproval)) {
        throw new ConfigError('feishu.permissionApproval must be an object when provided', configPath);
    }
    const permissionApprovalEnabled = rawPermissionApproval?.['enabled'];
    if (
        permissionApprovalEnabled !== undefined &&
        typeof permissionApprovalEnabled !== 'boolean'
    ) {
        throw new ConfigError('feishu.permissionApproval.enabled must be a boolean', configPath);
    }
    const isApprovalActive = permissionApprovalEnabled !== false;
    let permissionApprovalTimeoutMs: number | undefined;
    if (isApprovalActive) {
        if (rawPermissionApproval === undefined) {
            throw new ConfigError(
                'feishu.permissionApproval.timeoutMs must be explicitly configured unless feishu.permissionApproval.enabled is false',
                configPath,
            );
        }
        permissionApprovalTimeoutMs = assertRequiredPositiveNumber(
            rawPermissionApproval['timeoutMs'],
            'feishu.permissionApproval.timeoutMs',
            configPath,
        );
    } else {
        permissionApprovalTimeoutMs = assertOptionalPositiveNumber(
            rawPermissionApproval?.['timeoutMs'],
            'feishu.permissionApproval.timeoutMs',
            configPath,
        );
    }

    const rawSession = raw['session'];
    if (!isRecord(rawSession)) {
        throw new ConfigError('config.session must be an object', configPath);
    }
    const repoPath = resolveFromConfigDir(
        assertNonEmptyString(rawSession['repoPath'], 'session.repoPath', configPath),
        configDir,
    );
    const worktreeRootDir = resolveFromConfigDir(
        assertNonEmptyString(rawSession['worktreeRootDir'], 'session.worktreeRootDir', configPath),
        configDir,
    );
    const workspaceFilePath = resolveFromConfigDir(
        assertNonEmptyString(
            rawSession['workspaceFilePath'],
            'session.workspaceFilePath',
            configPath,
        ),
        configDir,
    );
    const promptTimeoutMs = assertRequiredPositiveNumber(
        rawSession['promptTimeoutMs'],
        'session.promptTimeoutMs',
        configPath,
    );
    if (
        isApprovalActive &&
        permissionApprovalTimeoutMs !== undefined &&
        permissionApprovalTimeoutMs >= promptTimeoutMs
    ) {
        throw new ConfigError(
            `feishu.permissionApproval.timeoutMs (${permissionApprovalTimeoutMs}) must be strictly less than session.promptTimeoutMs (${promptTimeoutMs})`,
            configPath,
        );
    }
    const rawMcpServers = rawSession['mcpServers'];
    if (rawMcpServers !== undefined) {
        if (!Array.isArray(rawMcpServers)) {
            throw new ConfigError('session.mcpServers must be an array when provided', configPath);
        }
        for (let i = 0; i < rawMcpServers.length; i++) {
            const item = rawMcpServers[i];
            if (!isRecord(item) || typeof item['name'] !== 'string' || item['name'].trim() === '') {
                throw new ConfigError(
                    `session.mcpServers[${i}] must be an object with a non-empty name`,
                    configPath,
                );
            }
        }
    }

    const rawAgent = raw['agent'];
    if (!isRecord(rawAgent)) {
        throw new ConfigError('config.agent must be an object', configPath);
    }
    const provider = rawAgent['provider'];
    if (provider !== 'opencode' && provider !== 'agy') {
        throw new ConfigError("agent.provider must be 'opencode' or 'agy'", configPath);
    }
    const agentTimeoutMs = assertRequiredPositiveNumber(
        rawAgent['timeoutMs'],
        'agent.timeoutMs',
        configPath,
    );

    const rawStorage = raw['storage'];
    if (rawStorage !== undefined && !isRecord(rawStorage)) {
        throw new ConfigError('config.storage must be an object when provided', configPath);
    }
    const rawDbPath = rawStorage?.['dbPath'];
    let resolvedDbPath: string;
    if (rawDbPath === undefined) {
        resolvedDbPath = path.resolve(configDir, 'data', 'bugrca.sqlite');
    } else {
        const trimmedDb = assertNonEmptyString(rawDbPath, 'storage.dbPath', configPath);
        resolvedDbPath =
            trimmedDb === ':memory:' ? ':memory:' : resolveFromConfigDir(trimmedDb, configDir);
    }

    const rawPoller = raw['poller'];
    if (rawPoller !== undefined && !isRecord(rawPoller)) {
        throw new ConfigError('config.poller must be an object when provided', configPath);
    }
    const pollerEnabled = rawPoller?.['enabled'] ?? false;
    if (typeof pollerEnabled !== 'boolean') {
        throw new ConfigError('poller.enabled must be a boolean', configPath);
    }
    const pollerIntervalMs =
        assertOptionalPositiveNumber(rawPoller?.['intervalMs'], 'poller.intervalMs', configPath) ??
        DEFAULT_POLLER_INTERVAL_MS;
    const pollerConcurrency =
        assertOptionalPositiveInteger(
            rawPoller?.['concurrency'],
            'poller.concurrency',
            configPath,
        ) ?? DEFAULT_POLLER_CONCURRENCY;

    const feishuConfig: ResolvedBugRcaConfig['feishu'] = {
        gatewayUrl,
        email: feishuEmail,
        password: feishuPassword,
        defaultChatId: feishuDefaultChatId,
        ...(allowedChatIds !== undefined && { allowedChatIds }),
        ...(botOpenId !== undefined && { botOpenId }),
        ...(reconnectDelayMs !== undefined && { reconnectDelayMs }),
        ...(maxReconnectDelayMs !== undefined && { maxReconnectDelayMs }),
        ...(heartbeatIntervalMs !== undefined && { heartbeatIntervalMs }),
        ...(heartbeatTimeoutMs !== undefined && { heartbeatTimeoutMs }),
        ...(maxCardMarkdownLength !== undefined && { maxCardMarkdownLength }),
        ...(allowedUserIds !== undefined && { allowedUserIds }),
        ...(allowedOpenIds !== undefined && { allowedOpenIds }),
        ...(rawPermissionApproval !== undefined && {
            permissionApproval: {
                ...(permissionApprovalEnabled !== undefined && {
                    enabled: permissionApprovalEnabled,
                }),
                ...(permissionApprovalTimeoutMs !== undefined && {
                    timeoutMs: permissionApprovalTimeoutMs,
                }),
            },
        }),
    };

    const sessionConfig: ResolvedBugRcaConfig['session'] = {
        ...(rawSession as unknown as BugRcaConfig['session']),
        repoPath,
        worktreeRootDir,
        workspaceFilePath,
        promptTimeoutMs,
    };

    const storageConfig: ResolvedBugRcaConfig['storage'] = {
        ...(rawStorage as BugRcaConfig['storage']),
        dbPath: resolvedDbPath,
    };

    return {
        configPath,
        zentao: {
            baseUrl: zentaoBaseUrl,
            account: zentaoAccount,
            password: zentaoPassword,
            ...(zentaoProductConcurrency !== undefined && {
                productConcurrency: zentaoProductConcurrency,
            }),
        },
        feishu: feishuConfig,
        session: sessionConfig,
        agent: {
            ...(rawAgent as unknown as BugRcaConfig['agent']),
            timeoutMs: agentTimeoutMs,
        },
        storage: storageConfig,
        poller: {
            enabled: pollerEnabled,
            intervalMs: pollerIntervalMs,
            concurrency: pollerConcurrency,
        },
    };
}

/**
 * Dynamically imports and validates a TypeScript `BugRcaConfig` module (`export default defineConfig(...)`
 * or `export const config = defineConfig(...)`).
 */
export async function loadBugRcaConfig(options?: {
    configPath?: string | undefined;
    cwd?: string | undefined;
}): Promise<ResolvedBugRcaConfig> {
    const resolvedPath = resolveConfigPath(options?.configPath, options?.cwd);

    try {
        await access(resolvedPath);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            throw new ConfigError(
                `Config file not found at '${resolvedPath}'. Copy 'bugrca.config.example.ts' to 'bugrca.config.ts' and fill in your credentials and paths.`,
                resolvedPath,
                err,
            );
        }
        throw new ConfigError(`Unable to access config file '${resolvedPath}'`, resolvedPath, err);
    }

    let imported: unknown;
    try {
        imported = await import(pathToFileURL(resolvedPath).href);
    } catch (err) {
        throw new ConfigError(
            `Failed to load config file '${resolvedPath}': ${err instanceof Error ? err.message : String(err)}`,
            resolvedPath,
            err,
        );
    }

    const mod = isRecord(imported) ? imported : {};
    const candidate = mod['default'] ?? mod['config'] ?? imported;
    return validateBugRcaConfig(candidate, path.dirname(resolvedPath), resolvedPath);
}
