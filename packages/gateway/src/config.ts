import { access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError } from '@bugrca/shared';
import {
    ParseError,
    isRecord,
    parseArray,
    parseEnum,
    parseInteger,
    parseNonEmptyString,
    parsePositiveInteger,
    parseString,
    type Parser,
} from '@bugrca/shared';
import {
    isEmailDomainAllowed,
    isValidCorporateEmail,
    normalizeEmailDomain,
    type GatewaySeedUserConfig,
    type ResolvedGatewayConfig,
} from './configTypes';
import { normalizeGatewayEmail } from './store';

export * from './configTypes';

const DEFAULT_GATEWAY_CONFIG_FILENAME = 'bugrca.gateway.config.ts';
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 8787;
const DEFAULT_WS_PATH = '/ws';
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;
const DEFAULT_CARD_ACTION_TIMEOUT_MS = 2_500;
const DEFAULT_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DB_PATH = './data/gateway.sqlite';

const FEISHU_DOMAINS = ['feishu', 'lark'] as const;
const SEED_USER_ROLES = ['user', 'admin'] as const;

/**
 * Runs a field parser on an unknown config value and wraps any `ParseError` into a `ConfigError`.
 *
 * @param parser - Parser function used to validate and extract the field value.
 * @param value - Raw value read from the configuration object.
 * @param fieldPath - Dot-delimited field path included in error messages.
 * @param configPath - Optional path to the config file being validated, attached to thrown `ConfigError` instances.
 * @returns The parsed value of type `T`.
 */
function parseConfigField<T>(
    parser: Parser<T>,
    value: unknown,
    fieldPath: string,
    configPath?: string,
): T {
    try {
        return parser(value, fieldPath);
    } catch (err) {
        if (err instanceof ParseError) {
            throw new ConfigError(err.message, configPath, err);
        }
        throw err;
    }
}

/**
 * Validates that a password value is a string containing at least one non-whitespace character without trimming it.
 *
 * @param value - Raw password value to validate.
 * @param fieldPath - Dot-delimited field path included in thrown `ParseError` messages.
 * @returns The original untrimmed password string.
 */
const parseRawPassword: Parser<string> = (value: unknown, fieldPath: string): string => {
    const raw = parseString(value, fieldPath);
    if (raw.trim().length === 0) {
        throw new ParseError(fieldPath, 'non-empty string', value);
    }
    return raw;
};

const parseNonEmptyStringArray = parseArray(parseNonEmptyString);
const parseFeishuDomain = parseEnum(FEISHU_DOMAINS);
const parseSeedRole = parseEnum(SEED_USER_ROLES);

/**
 * Parses an optional array of non-empty strings from configuration, returning an empty array when omitted.
 *
 * @param value - Raw field value to parse, or `undefined`.
 * @param fieldPath - Dot-delimited field path included in error messages.
 * @param configPath - Optional path to the config file being validated.
 * @returns An array of validated non-empty strings, or an empty array if `value` is `undefined`.
 */
function parseOptionalStringList(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): string[] {
    if (value === undefined) {
        return [];
    }
    return parseConfigField(parseNonEmptyStringArray, value, fieldPath, configPath);
}

/**
 * Validates and resolves the optional `server` section of the gateway configuration, applying defaults for omitted fields.
 * Throws a `ConfigError` if `rawServer` is not an object, `port` is outside `0..65535`, or `path` does not start with `/`.
 *
 * @param rawServer - Raw `server` configuration value, or `undefined`.
 * @param configPath - Optional path to the config file being validated.
 * @returns The resolved `server` configuration object with all defaults populated.
 */
function parseServerSection(
    rawServer: unknown,
    configPath?: string,
): ResolvedGatewayConfig['server'] {
    if (rawServer !== undefined && !isRecord(rawServer)) {
        throw new ConfigError('server must be an object when provided', configPath);
    }
    const s = rawServer ?? {};

    const host =
        s['host'] !== undefined
            ? parseConfigField(parseNonEmptyString, s['host'], 'server.host', configPath)
            : DEFAULT_HOST;

    let port = DEFAULT_PORT;
    if (s['port'] !== undefined) {
        port = parseConfigField(parseInteger, s['port'], 'server.port', configPath);
        if (port < 0 || port > 65535) {
            throw new ConfigError('server.port must be an integer between 0 and 65535', configPath);
        }
    }

    const wsPath =
        s['path'] !== undefined
            ? parseConfigField(parseNonEmptyString, s['path'], 'server.path', configPath)
            : DEFAULT_WS_PATH;
    if (!wsPath.startsWith('/')) {
        throw new ConfigError('server.path must start with /', configPath);
    }

    const publicUrl =
        s['publicUrl'] !== undefined
            ? parseConfigField(parseNonEmptyString, s['publicUrl'], 'server.publicUrl', configPath)
            : `ws://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}${wsPath}`;

    const authTimeoutMs =
        s['authTimeoutMs'] !== undefined
            ? parseConfigField(parsePositiveInteger, s['authTimeoutMs'], 'server.authTimeoutMs', configPath)
            : DEFAULT_AUTH_TIMEOUT_MS;
    const heartbeatTimeoutMs =
        s['heartbeatTimeoutMs'] !== undefined
            ? parseConfigField(parsePositiveInteger, s['heartbeatTimeoutMs'], 'server.heartbeatTimeoutMs', configPath)
            : DEFAULT_HEARTBEAT_TIMEOUT_MS;
    const cardActionTimeoutMs =
        s['cardActionTimeoutMs'] !== undefined
            ? parseConfigField(parsePositiveInteger, s['cardActionTimeoutMs'], 'server.cardActionTimeoutMs', configPath)
            : DEFAULT_CARD_ACTION_TIMEOUT_MS;
    const claimTtlMs =
        s['claimTtlMs'] !== undefined
            ? parseConfigField(parsePositiveInteger, s['claimTtlMs'], 'server.claimTtlMs', configPath)
            : DEFAULT_CLAIM_TTL_MS;

    return {
        host,
        port,
        path: wsPath,
        publicUrl,
        authTimeoutMs,
        heartbeatTimeoutMs,
        cardActionTimeoutMs,
        claimTtlMs,
    };
}

/**
 * Validates and resolves the required `feishu` section of the gateway configuration, deduplicating allowlists and normalizing emails and domains.
 * Throws a `ConfigError` if the section is missing, required credentials are invalid, or any admin email fails validation or domain restrictions.
 *
 * @param rawFeishu - Raw `feishu` configuration value.
 * @param configPath - Optional path to the config file being validated.
 * @returns The resolved `feishu` configuration object.
 */
function parseFeishuSection(
    rawFeishu: unknown,
    configPath?: string,
): ResolvedGatewayConfig['feishu'] {
    if (!isRecord(rawFeishu)) {
        throw new ConfigError('feishu config section is required', configPath);
    }
    const appId = parseConfigField(parseNonEmptyString, rawFeishu['appId'], 'feishu.appId', configPath);
    const appSecret = parseConfigField(parseNonEmptyString, rawFeishu['appSecret'], 'feishu.appSecret', configPath);
    const domain =
        rawFeishu['domain'] !== undefined
            ? parseConfigField(parseFeishuDomain, rawFeishu['domain'], 'feishu.domain', configPath)
            : undefined;
    const botOpenId =
        rawFeishu['botOpenId'] !== undefined
            ? parseConfigField(parseNonEmptyString, rawFeishu['botOpenId'], 'feishu.botOpenId', configPath)
            : undefined;
    const adminOpenIds = Array.from(
        new Set(parseOptionalStringList(rawFeishu['adminOpenIds'], 'feishu.adminOpenIds', configPath)),
    );
    const adminUserIds = Array.from(
        new Set(parseOptionalStringList(rawFeishu['adminUserIds'], 'feishu.adminUserIds', configPath)),
    );
    const allowedEmailDomains = Array.from(
        new Set(
            parseOptionalStringList(
                rawFeishu['allowedEmailDomains'],
                'feishu.allowedEmailDomains',
                configPath,
            ).map((rawDomain, idx) => {
                const normalizedDomain = normalizeEmailDomain(rawDomain);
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
            parseOptionalStringList(rawFeishu['adminEmails'], 'feishu.adminEmails', configPath).map(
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
            ? parseConfigField(parseNonEmptyString, rawFeishu['allowedTenantKey'], 'feishu.allowedTenantKey', configPath)
            : undefined;

    const feishu: ResolvedGatewayConfig['feishu'] = {
        appId,
        appSecret,
        adminEmails,
        adminOpenIds,
        adminUserIds,
        allowedEmailDomains,
    };
    if (domain !== undefined) feishu.domain = domain;
    if (botOpenId !== undefined) feishu.botOpenId = botOpenId;
    if (allowedTenantKey !== undefined) feishu.allowedTenantKey = allowedTenantKey;
    return feishu;
}

/**
 * Validates and normalizes the optional `seedUsers` array against email format rules and allowed email domains.
 * Throws a `ConfigError` if `rawSeedUsers` is not an array or any entry has invalid fields or a disallowed email domain.
 *
 * @param rawSeedUsers - Raw `seedUsers` configuration value, or `undefined`.
 * @param allowedEmailDomains - Normalized list of permitted email domains from the `feishu` section.
 * @param configPath - Optional path to the config file being validated.
 * @returns An array of validated `GatewaySeedUserConfig` entries, or an empty array when omitted.
 */
function parseSeedUsersSection(
    rawSeedUsers: unknown,
    allowedEmailDomains: readonly string[],
    configPath?: string,
): GatewaySeedUserConfig[] {
    if (rawSeedUsers === undefined) {
        return [];
    }
    if (!Array.isArray(rawSeedUsers)) {
        throw new ConfigError('seedUsers must be an array', configPath);
    }
    return rawSeedUsers.map((entry, idx) => {
        if (!isRecord(entry)) {
            throw new ConfigError(`seedUsers[${idx}] must be an object`, configPath);
        }
        const seedEmail = normalizeGatewayEmail(
            parseConfigField(parseNonEmptyString, entry['email'], `seedUsers[${idx}].email`, configPath),
        );
        if (!isValidCorporateEmail(seedEmail)) {
            throw new ConfigError(`seedUsers[${idx}].email must be a valid email address`, configPath);
        }
        if (!isEmailDomainAllowed(seedEmail, allowedEmailDomains)) {
            throw new ConfigError(
                `seedUsers[${idx}].email (${seedEmail}) violates feishu.allowedEmailDomains`,
                configPath,
            );
        }
        const seed: GatewaySeedUserConfig = {
            email: seedEmail,
            password: parseConfigField(
                parseRawPassword,
                entry['password'],
                `seedUsers[${idx}].password`,
                configPath,
            ),
        };
        if (entry['feishuOpenId'] !== undefined) {
            seed.feishuOpenId = parseConfigField(
                parseNonEmptyString,
                entry['feishuOpenId'],
                `seedUsers[${idx}].feishuOpenId`,
                configPath,
            );
        }
        if (entry['feishuUserId'] !== undefined) {
            seed.feishuUserId = parseConfigField(
                parseNonEmptyString,
                entry['feishuUserId'],
                `seedUsers[${idx}].feishuUserId`,
                configPath,
            );
        }
        if (entry['role'] !== undefined) {
            seed.role = parseConfigField(parseSeedRole, entry['role'], `seedUsers[${idx}].role`, configPath);
        }
        return seed;
    });
}

/**
 * Resolves the absolute path to the gateway configuration file from an explicit path, `BUGRCA_GATEWAY_CONFIG`, or the default filename.
 *
 * @param explicitPath - Optional explicit config file path (absolute or relative to `cwd`).
 * @param cwd - Optional base working directory for resolving relative paths; defaults to `process.cwd()`.
 * @returns The resolved absolute path to the gateway config file.
 */
export function resolveGatewayConfigPath(explicitPath?: string, cwd = process.cwd()): string {
    const chosen =
        explicitPath ?? process.env['BUGRCA_GATEWAY_CONFIG'] ?? DEFAULT_GATEWAY_CONFIG_FILENAME;
    return path.isAbsolute(chosen) ? chosen : path.resolve(cwd, chosen);
}

/**
 * Validates a raw gateway configuration object and resolves defaults, relative storage paths, and seed users.
 * Throws a `ConfigError` if the root value or any section fails validation.
 *
 * @param raw - Unknown configuration value exported by a config module or provided programmatically.
 * @param baseDir - Optional base directory for resolving a relative `storage.dbPath`; defaults to `process.cwd()`.
 * @param configPath - Optional config file path attached to thrown `ConfigError` instances.
 * @returns The fully validated `ResolvedGatewayConfig`.
 */
export function validateGatewayConfig(
    raw: unknown,
    baseDir = process.cwd(),
    configPath?: string,
): ResolvedGatewayConfig {
    if (!isRecord(raw)) {
        throw new ConfigError('Gateway config must export an object', configPath);
    }

    const server = parseServerSection(raw['server'], configPath);
    const feishu = parseFeishuSection(raw['feishu'], configPath);

    const rawStorage = raw['storage'];
    if (rawStorage !== undefined && !isRecord(rawStorage)) {
        throw new ConfigError('storage must be an object when provided', configPath);
    }
    const rawDbPath =
        rawStorage?.['dbPath'] !== undefined
            ? parseConfigField(parseNonEmptyString, rawStorage['dbPath'], 'storage.dbPath', configPath)
            : DEFAULT_DB_PATH;
    const dbPath =
        rawDbPath === ':memory:' || path.isAbsolute(rawDbPath)
            ? rawDbPath
            : path.resolve(baseDir, rawDbPath);

    const seedUsers = parseSeedUsersSection(raw['seedUsers'], feishu.allowedEmailDomains, configPath);

    return {
        server,
        feishu,
        storage: { dbPath },
        seedUsers,
    };
}

/**
 * Locates, dynamically imports, and validates the gateway configuration module from disk.
 * Throws a `ConfigError` if the config file is missing, fails to import, or fails schema validation.
 *
 * @param options - Optional loader options specifying `configPath` and working directory `cwd`.
 * @returns A promise resolving to the validated `ResolvedGatewayConfig`.
 */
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
