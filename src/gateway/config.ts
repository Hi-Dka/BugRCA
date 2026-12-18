import { access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError } from '../config';
import { isRecord } from '../utils';
import { normalizeGatewayEmail } from './GatewayStore';

const DEFAULT_GATEWAY_CONFIG_FILENAME = 'bugrca.gateway.config.ts';
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 8787;
const DEFAULT_WS_PATH = '/ws';
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;
const DEFAULT_CARD_ACTION_TIMEOUT_MS = 2_500;
const DEFAULT_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DB_PATH = './data/gateway.sqlite';

export interface GatewaySeedUserConfig {
    email: string;
    password: string;
    feishuOpenId?: string | undefined;
    feishuUserId?: string | undefined;
    role?: 'user' | 'admin' | undefined;
}

export interface GatewayConfig {
    server?: {
        host?: string | undefined;
        port?: number | undefined;
        path?: string | undefined;
        publicUrl?: string | undefined;
        authTimeoutMs?: number | undefined;
        heartbeatTimeoutMs?: number | undefined;
        cardActionTimeoutMs?: number | undefined;
        claimTtlMs?: number | undefined;
    } | undefined;
    feishu: {
        appId: string;
        appSecret: string;
        domain?: 'feishu' | 'lark' | undefined;
        botOpenId?: string | undefined;
        adminEmails?: readonly string[] | undefined;
        adminOpenIds?: readonly string[] | undefined;
        adminUserIds?: readonly string[] | undefined;
        allowedEmailDomains?: readonly string[] | undefined;
        allowedTenantKey?: string | undefined;
    };
    storage?: {
        dbPath?: string | undefined;
    } | undefined;
    seedUsers?: readonly GatewaySeedUserConfig[] | undefined;
}

export interface ResolvedGatewayConfig {
    server: {
        host: string;
        port: number;
        path: string;
        publicUrl: string;
        authTimeoutMs: number;
        heartbeatTimeoutMs: number;
        cardActionTimeoutMs: number;
        claimTtlMs: number;
    };
    feishu: {
        appId: string;
        appSecret: string;
        domain?: 'feishu' | 'lark' | undefined;
        botOpenId?: string | undefined;
        adminEmails: string[];
        adminOpenIds: string[];
        adminUserIds: string[];
        allowedEmailDomains: string[];
        allowedTenantKey?: string | undefined;
    };
    storage: {
        dbPath: string;
    };
    seedUsers: GatewaySeedUserConfig[];
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidCorporateEmail(email: string): boolean {
    return EMAIL_REGEX.test(email.trim());
}

export function normalizeEmailDomain(domain: string): string {
    return domain.trim().toLowerCase().replace(/^@+/, '');
}

export function isEmailDomainAllowed(
    email: string,
    allowedDomains: readonly string[],
): boolean {
    if (allowedDomains.length === 0) {
        return true;
    }
    const normalized = normalizeGatewayEmail(email);
    const atIdx = normalized.lastIndexOf('@');
    if (atIdx < 0) {
        return false;
    }
    const domain = normalized.slice(atIdx + 1);
    return allowedDomains.some((allowed) => normalizeEmailDomain(allowed) === domain);
}

export function defineGatewayConfig(config: GatewayConfig): GatewayConfig {
    return config;
}

function assertNonEmptyString(value: unknown, fieldPath: string, configPath?: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new ConfigError(`${fieldPath} must be a non-empty string`, configPath);
    }
    return value.trim();
}

function assertPasswordString(value: unknown, fieldPath: string, configPath?: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new ConfigError(`${fieldPath} must be a non-empty string`, configPath);
    }
    return value;
}

function assertPositiveInt(value: unknown, fieldPath: string, configPath?: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        throw new ConfigError(`${fieldPath} must be a positive integer`, configPath);
    }
    return value;
}

function assertStringArray(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): string[] {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new ConfigError(`${fieldPath} must be an array of non-empty strings`, configPath);
    }
    return value.map((item, idx) => assertNonEmptyString(item, `${fieldPath}[${idx}]`, configPath));
}

export function resolveGatewayConfigPath(explicitPath?: string, cwd = process.cwd()): string {
    const chosen = explicitPath ?? process.env['BUGRCA_GATEWAY_CONFIG'] ?? DEFAULT_GATEWAY_CONFIG_FILENAME;
    return path.isAbsolute(chosen) ? chosen : path.resolve(cwd, chosen);
}

export function validateGatewayConfig(
    raw: unknown,
    baseDir = process.cwd(),
    configPath?: string,
): ResolvedGatewayConfig {
    if (!isRecord(raw)) {
        throw new ConfigError('Gateway config must export an object', configPath);
    }

    const rawServer = raw['server'];
    if (rawServer !== undefined && !isRecord(rawServer)) {
        throw new ConfigError('server must be an object when provided', configPath);
    }

    const host =
        rawServer?.['host'] !== undefined
            ? assertNonEmptyString(rawServer['host'], 'server.host', configPath)
            : DEFAULT_HOST;
    let port = DEFAULT_PORT;
    if (rawServer?.['port'] !== undefined) {
        const rawPort = rawServer['port'];
        if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
            throw new ConfigError('server.port must be an integer between 0 and 65535', configPath);
        }
        port = rawPort;
    }
    const wsPath =
        rawServer?.['path'] !== undefined
            ? assertNonEmptyString(rawServer['path'], 'server.path', configPath)
            : DEFAULT_WS_PATH;
    if (!wsPath.startsWith('/')) {
        throw new ConfigError('server.path must start with /', configPath);
    }

    const publicUrl =
        rawServer?.['publicUrl'] !== undefined
            ? assertNonEmptyString(rawServer['publicUrl'], 'server.publicUrl', configPath)
            : `ws://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}${wsPath}`;

    const authTimeoutMs =
        rawServer?.['authTimeoutMs'] !== undefined
            ? assertPositiveInt(rawServer['authTimeoutMs'], 'server.authTimeoutMs', configPath)
            : DEFAULT_AUTH_TIMEOUT_MS;
    const heartbeatTimeoutMs =
        rawServer?.['heartbeatTimeoutMs'] !== undefined
            ? assertPositiveInt(rawServer['heartbeatTimeoutMs'], 'server.heartbeatTimeoutMs', configPath)
            : DEFAULT_HEARTBEAT_TIMEOUT_MS;
    const cardActionTimeoutMs =
        rawServer?.['cardActionTimeoutMs'] !== undefined
            ? assertPositiveInt(rawServer['cardActionTimeoutMs'], 'server.cardActionTimeoutMs', configPath)
            : DEFAULT_CARD_ACTION_TIMEOUT_MS;
    const claimTtlMs =
        rawServer?.['claimTtlMs'] !== undefined
            ? assertPositiveInt(rawServer['claimTtlMs'], 'server.claimTtlMs', configPath)
            : DEFAULT_CLAIM_TTL_MS;

    const rawFeishu = raw['feishu'];
    if (!isRecord(rawFeishu)) {
        throw new ConfigError('feishu config section is required', configPath);
    }
    const appId = assertNonEmptyString(rawFeishu['appId'], 'feishu.appId', configPath);
    const appSecret = assertNonEmptyString(rawFeishu['appSecret'], 'feishu.appSecret', configPath);
    const rawDomain = rawFeishu['domain'];
    if (rawDomain !== undefined && rawDomain !== 'feishu' && rawDomain !== 'lark') {
        throw new ConfigError('feishu.domain must be "feishu" or "lark"', configPath);
    }
    const botOpenId =
        rawFeishu['botOpenId'] !== undefined
            ? assertNonEmptyString(rawFeishu['botOpenId'], 'feishu.botOpenId', configPath)
            : undefined;
    const adminOpenIds = Array.from(
        new Set(assertStringArray(rawFeishu['adminOpenIds'], 'feishu.adminOpenIds', configPath)),
    );
    const adminUserIds = Array.from(
        new Set(assertStringArray(rawFeishu['adminUserIds'], 'feishu.adminUserIds', configPath)),
    );
    const allowedEmailDomains = Array.from(
        new Set(
            assertStringArray(
                rawFeishu['allowedEmailDomains'],
                'feishu.allowedEmailDomains',
                configPath,
            ).map((domain, idx) => {
                const normalizedDomain = normalizeEmailDomain(domain);
                if (!normalizedDomain || /\s|\//.test(normalizedDomain) || !normalizedDomain.includes('.')) {
                    throw new ConfigError(
                        `feishu.allowedEmailDomains[${idx}] must be a valid domain name`,
                        configPath,
                    );
                }
                return normalizedDomain;
            }),
        ),
    );
    const adminEmails = Array.from(
        new Set(
            assertStringArray(rawFeishu['adminEmails'], 'feishu.adminEmails', configPath).map(
                (rawEmail, idx) => {
                    const email = normalizeGatewayEmail(rawEmail);
                    if (!isValidCorporateEmail(email)) {
                        throw new ConfigError(
                            `feishu.adminEmails[${idx}] must be a valid email address`,
                            configPath,
                        );
                    }
                    if (!isEmailDomainAllowed(email, allowedEmailDomains)) {
                        throw new ConfigError(
                            `feishu.adminEmails[${idx}] (${email}) violates feishu.allowedEmailDomains`,
                            configPath,
                        );
                    }
                    return email;
                },
            ),
        ),
    );
    const allowedTenantKey =
        rawFeishu['allowedTenantKey'] !== undefined
            ? assertNonEmptyString(
                  rawFeishu['allowedTenantKey'],
                  'feishu.allowedTenantKey',
                  configPath,
              )
            : undefined;

    const rawStorage = raw['storage'];
    if (rawStorage !== undefined && !isRecord(rawStorage)) {
        throw new ConfigError('storage must be an object when provided', configPath);
    }
    const rawDbPath =
        rawStorage?.['dbPath'] !== undefined
            ? assertNonEmptyString(rawStorage['dbPath'], 'storage.dbPath', configPath)
            : DEFAULT_DB_PATH;
    const dbPath =
        rawDbPath === ':memory:' || path.isAbsolute(rawDbPath)
            ? rawDbPath
            : path.resolve(baseDir, rawDbPath);

    const rawSeedUsers = raw['seedUsers'];
    const seedUsers: GatewaySeedUserConfig[] = [];
    if (rawSeedUsers !== undefined) {
        if (!Array.isArray(rawSeedUsers)) {
            throw new ConfigError('seedUsers must be an array', configPath);
        }
        for (let i = 0; i < rawSeedUsers.length; i++) {
            const entry = rawSeedUsers[i];
            if (!isRecord(entry)) {
                throw new ConfigError(`seedUsers[${i}] must be an object`, configPath);
            }
            const role = entry['role'];
            if (role !== undefined && role !== 'user' && role !== 'admin') {
                throw new ConfigError(`seedUsers[${i}].role must be "user" or "admin"`, configPath);
            }
            const seedEmail = normalizeGatewayEmail(
                assertNonEmptyString(entry['email'], `seedUsers[${i}].email`, configPath),
            );
            if (!isValidCorporateEmail(seedEmail)) {
                throw new ConfigError(
                    `seedUsers[${i}].email must be a valid email address`,
                    configPath,
                );
            }
            if (!isEmailDomainAllowed(seedEmail, allowedEmailDomains)) {
                throw new ConfigError(
                    `seedUsers[${i}].email (${seedEmail}) violates feishu.allowedEmailDomains`,
                    configPath,
                );
            }
            const seed: GatewaySeedUserConfig = {
                email: seedEmail,
                password: assertPasswordString(
                    entry['password'],
                    `seedUsers[${i}].password`,
                    configPath,
                ),
            };
            if (entry['feishuOpenId'] !== undefined) {
                seed.feishuOpenId = assertNonEmptyString(
                    entry['feishuOpenId'],
                    `seedUsers[${i}].feishuOpenId`,
                    configPath,
                );
            }
            if (entry['feishuUserId'] !== undefined) {
                seed.feishuUserId = assertNonEmptyString(
                    entry['feishuUserId'],
                    `seedUsers[${i}].feishuUserId`,
                    configPath,
                );
            }
            if (role !== undefined) {
                seed.role = role;
            }
            seedUsers.push(seed);
        }
    }

    return {
        server: {
            host,
            port,
            path: wsPath,
            publicUrl,
            authTimeoutMs,
            heartbeatTimeoutMs,
            cardActionTimeoutMs,
            claimTtlMs,
        },
        feishu: {
            appId,
            appSecret,
            ...(rawDomain !== undefined && { domain: rawDomain }),
            ...(botOpenId !== undefined && { botOpenId }),
            adminEmails,
            adminOpenIds,
            adminUserIds,
            allowedEmailDomains,
            ...(allowedTenantKey !== undefined && { allowedTenantKey }),
        },
        storage: {
            dbPath,
        },
        seedUsers,
    };
}

export async function loadGatewayConfig(options?: {
    configPath?: string | undefined;
    cwd?: string | undefined;
}): Promise<ResolvedGatewayConfig> {
    const resolvedPath = resolveGatewayConfigPath(options?.configPath, options?.cwd);
    try {
        await access(resolvedPath);
    } catch (err) {
        throw new ConfigError(
            `Gateway config file not found at ${resolvedPath} (copy bugrca.gateway.config.example.ts to ${DEFAULT_GATEWAY_CONFIG_FILENAME} to get started)`,
            resolvedPath,
            err,
        );
    }

    let imported: unknown;
    try {
        imported = await import(pathToFileURL(resolvedPath).href);
    } catch (err) {
        throw new ConfigError(`Failed loading gateway config at ${resolvedPath}`, resolvedPath, err);
    }

    const exported =
        isRecord(imported) && 'default' in imported ? imported['default'] : imported;
    return validateGatewayConfig(exported, path.dirname(resolvedPath), resolvedPath);
}
