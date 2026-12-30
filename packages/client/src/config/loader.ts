import { access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isBuiltinAgentProvider } from '../agent';
import {
    isRecord,
    parseArray,
    parseBoolean,
    parseNonEmptyString,
    parsePositiveInteger,
    parseString,
} from '@bugrca/shared';
import {
    ConfigError,
    parseFeishuSection,
    parseOptionalField,
    parsePositiveFiniteNumber,
    parseRequiredPositiveTimeout,
    runConfigParser,
} from './parsers';
import { loadAgentPromptTemplates, parseAgentPromptsConfig } from './promptLoader';
import { type BugRcaConfig, type ResolvedBugRcaConfig } from './types';

export { ConfigError };

const DEFAULT_CONFIG_FILENAME = 'bugrca.config.ts';
const DEFAULT_POLLER_INTERVAL_MS = 60_000;
const DEFAULT_POLLER_CONCURRENCY = 1;

/**
 * Identity helper providing TypeScript type checking and autocomplete for `bugrca.config.ts` configuration objects.
 *
 * @param config - BugRCA configuration object.
 * @returns The same `config` object unchanged.
 */
export function defineConfig(config: BugRcaConfig): BugRcaConfig {
    return config;
}

/**
 * Resolves a file or directory path against `configDir` when relative, or normalizes it when already absolute.
 *
 * @param rawPath - Raw path string from configuration.
 * @param configDir - Base directory of the configuration file.
 * @returns The resolved absolute path.
 */
function resolveFromConfigDir(rawPath: string, configDir: string): string {
    return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(configDir, rawPath);
}

/**
 * Resolves the configuration file path using an explicit `configPath`, the `BUGRCA_CONFIG` environment variable, or the default `bugrca.config.ts` in `cwd`.
 *
 * @param configPath - Optional explicit path to the configuration file.
 * @param cwd - Optional working directory used to resolve relative paths; defaults to `process.cwd()`.
 * @returns The resolved absolute path to the configuration file.
 */
export function resolveConfigPath(configPath?: string, cwd: string = process.cwd()): string {
    const candidate = configPath?.trim() || process.env['BUGRCA_CONFIG']?.trim();
    if (candidate && candidate.length > 0) {
        return path.resolve(cwd, candidate);
    }
    return path.resolve(cwd, DEFAULT_CONFIG_FILENAME);
}

/**
 * Validates a raw BugRCA configuration object, resolves relative filesystem paths against `configDir`, and applies defaults for optional storage and poller fields.
 * Throws a `ConfigError` if any required section, field, timeout relationship, or provider requirement is invalid.
 *
 * @param raw - Unvalidated configuration object loaded from file or supplied inline.
 * @param configDir - Base directory used to resolve relative paths in session, storage, and prompt settings.
 * @param configPath - Optional config file path label attached to thrown `ConfigError` instances; defaults to `'<inline>'`.
 * @returns The validated and path-resolved `ResolvedBugRcaConfig`.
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
    const zentaoBaseUrl = runConfigParser(
        parseNonEmptyString,
        rawZenTao['baseUrl'],
        'zentao.baseUrl',
        configPath,
    );
    const zentaoAccount = runConfigParser(
        parseNonEmptyString,
        rawZenTao['account'],
        'zentao.account',
        configPath,
    );
    const zentaoPassword = runConfigParser(
        parseNonEmptyString,
        rawZenTao['password'],
        'zentao.password',
        configPath,
    );
    const rawProductIds = runConfigParser(
        parseArray(parsePositiveInteger),
        rawZenTao['productIds'],
        'zentao.productIds',
        configPath,
    );
    if (rawProductIds.length === 0) {
        throw new ConfigError(
            'zentao.productIds must be a non-empty array of positive integers',
            configPath,
        );
    }
    const zentaoProductIds = [...new Set(rawProductIds)];
    const zentaoProductConcurrency = parseOptionalField(
        parsePositiveInteger,
        rawZenTao['productConcurrency'],
        'zentao.productConcurrency',
        configPath,
    );

    const { feishu, isApprovalActive, permissionApprovalTimeoutMs } = parseFeishuSection(
        raw['feishu'],
        configPath,
    );

    const rawSession = raw['session'];
    if (!isRecord(rawSession)) {
        throw new ConfigError('config.session must be an object', configPath);
    }
    const repoPath = resolveFromConfigDir(
        runConfigParser(parseNonEmptyString, rawSession['repoPath'], 'session.repoPath', configPath),
        configDir,
    );
    const worktreeRootDir = resolveFromConfigDir(
        runConfigParser(
            parseNonEmptyString,
            rawSession['worktreeRootDir'],
            'session.worktreeRootDir',
            configPath,
        ),
        configDir,
    );
    const workspaceFilePath = resolveFromConfigDir(
        runConfigParser(
            parseNonEmptyString,
            rawSession['workspaceFilePath'],
            'session.workspaceFilePath',
            configPath,
        ),
        configDir,
    );
    const promptTimeoutMs = parseRequiredPositiveTimeout(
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
    const provider = runConfigParser(
        parseNonEmptyString,
        rawAgent['provider'],
        'agent.provider',
        configPath,
    );
    const agentCommand = parseOptionalField(
        parseNonEmptyString,
        rawAgent['command'],
        'agent.command',
        configPath,
    );
    if (!isBuiltinAgentProvider(provider) && agentCommand === undefined) {
        throw new ConfigError(
            `agent.command is required when using custom ACP provider '${provider}'`,
            configPath,
        );
    }
    const agentArgs = parseOptionalField(
        parseArray(parseString),
        rawAgent['args'],
        'agent.args',
        configPath,
    );
    const agentTimeoutMs = parseRequiredPositiveTimeout(
        rawAgent['timeoutMs'],
        'agent.timeoutMs',
        configPath,
    );
    const agentPrompts = parseAgentPromptsConfig(rawAgent['prompts'], configDir, configPath);

    const rawStorage = raw['storage'];
    if (rawStorage !== undefined && !isRecord(rawStorage)) {
        throw new ConfigError('config.storage must be an object when provided', configPath);
    }
    const rawDbPath = rawStorage?.['dbPath'];
    let resolvedDbPath: string;
    if (rawDbPath === undefined) {
        resolvedDbPath = path.resolve(configDir, 'data', 'bugrca.sqlite');
    } else {
        const trimmedDb = runConfigParser(
            parseNonEmptyString,
            rawDbPath,
            'storage.dbPath',
            configPath,
        );
        resolvedDbPath =
            trimmedDb === ':memory:' ? ':memory:' : resolveFromConfigDir(trimmedDb, configDir);
    }

    const rawPoller = raw['poller'];
    if (rawPoller !== undefined && !isRecord(rawPoller)) {
        throw new ConfigError('config.poller must be an object when provided', configPath);
    }
    const pollerEnabled =
        parseOptionalField(parseBoolean, rawPoller?.['enabled'], 'poller.enabled', configPath) ??
        false;
    const pollerIntervalMs =
        parseOptionalField(
            parsePositiveFiniteNumber,
            rawPoller?.['intervalMs'],
            'poller.intervalMs',
            configPath,
        ) ?? DEFAULT_POLLER_INTERVAL_MS;
    const pollerConcurrency =
        parseOptionalField(
            parsePositiveInteger,
            rawPoller?.['concurrency'],
            'poller.concurrency',
            configPath,
        ) ?? DEFAULT_POLLER_CONCURRENCY;

    const zentao: ResolvedBugRcaConfig['zentao'] = {
        baseUrl: zentaoBaseUrl,
        account: zentaoAccount,
        password: zentaoPassword,
        productIds: zentaoProductIds,
    };
    if (zentaoProductConcurrency !== undefined) {
        zentao.productConcurrency = zentaoProductConcurrency;
    }

    const {
        prompts: _rawPrompts,
        provider: _rawProvider,
        command: _rawCommand,
        args: _rawArgs,
        ...agentRest
    } = rawAgent as unknown as BugRcaConfig['agent'];
    void _rawPrompts;
    void _rawProvider;
    void _rawCommand;
    void _rawArgs;
    const resolvedAgent: ResolvedBugRcaConfig['agent'] = {
        ...agentRest,
        provider,
        timeoutMs: agentTimeoutMs,
    };
    if (agentCommand !== undefined) {
        resolvedAgent.command = agentCommand;
    }
    if (agentArgs !== undefined) {
        resolvedAgent.args = agentArgs;
    }
    if (agentPrompts !== undefined) {
        resolvedAgent.prompts = agentPrompts;
    }

    return {
        configPath,
        zentao,
        feishu,
        session: {
            ...(rawSession as unknown as BugRcaConfig['session']),
            repoPath,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs,
        },
        agent: resolvedAgent,
        storage: {
            ...(rawStorage as BugRcaConfig['storage']),
            dbPath: resolvedDbPath,
        },
        poller: {
            enabled: pollerEnabled,
            intervalMs: pollerIntervalMs,
            concurrency: pollerConcurrency,
        },
    };
}

/**
 * Locates, dynamically imports, validates, and resolves a BugRCA configuration module, also loading any configured agent prompt template files.
 * Throws a `ConfigError` if the config file is missing, unreadable, fails to import, or fails validation.
 *
 * @param options - Optional lookup overrides specifying `configPath` and base `cwd`.
 * @returns The fully validated `ResolvedBugRcaConfig` with prompt templates loaded when configured.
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
    const resolved = validateBugRcaConfig(candidate, path.dirname(resolvedPath), resolvedPath);
    if (resolved.agent.prompts !== undefined) {
        resolved.agent.prompts.templates = await loadAgentPromptTemplates(
            resolved.agent.prompts,
            resolvedPath,
        );
    }
    return resolved;
}
