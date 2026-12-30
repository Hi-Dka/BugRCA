import { normalizeGatewayEmail } from './store';

/**
 * Represents a pre-configured seed user entry loaded from the gateway configuration file.
 */
export interface GatewaySeedUserConfig {
    email: string;
    password: string;
    feishuOpenId?: string | undefined;
    feishuUserId?: string | undefined;
    role?: 'user' | 'admin' | undefined;
}

/**
 * Represents the user-supplied gateway configuration before defaults and path resolution are applied.
 */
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

/**
 * Represents the validated, fully resolved gateway configuration with all defaults populated and paths normalized.
 */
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

/**
 * Checks whether an email string matches the basic corporate email format after trimming whitespace.
 *
 * @param email - Email address string to validate.
 * @returns `true` if the trimmed string contains local, `@`, domain, and TLD segments without whitespace; otherwise `false`.
 */
export function isValidCorporateEmail(email: string): boolean {
    return EMAIL_REGEX.test(email.trim());
}

/**
 * Normalizes an email domain string by trimming whitespace, lowercasing, and stripping leading `@` characters.
 *
 * @param domain - Raw domain string (with or without a leading `@`).
 * @returns The normalized lowercase domain string.
 */
export function normalizeEmailDomain(domain: string): string {
    return domain.trim().toLowerCase().replace(/^@+/, '');
}

/**
 * Checks whether an email address belongs to one of the configured allowed domains.
 * Allows all emails when `allowedDomains` is empty.
 *
 * @param email - Email address to check.
 * @param allowedDomains - List of permitted domain names.
 * @returns `true` if `allowedDomains` is empty or the email's domain matches a normalized allowed domain; otherwise `false`.
 */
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

/**
 * Returns the given `GatewayConfig` object unchanged to provide type checking and autocompletion in config files.
 *
 * @param config - Gateway configuration object to type-check.
 * @returns The same `GatewayConfig` object.
 */
export function defineGatewayConfig(config: GatewayConfig): GatewayConfig {
    return config;
}
