import {
    ConfigError,
    ParseError,
    isRecord,
    parseArray,
    parseBoolean,
    parseNonEmptyString,
    parseNumber,
    parsePositiveInteger,
    parseString,
    parseWebSocketUrl,
    type Parser,
} from '@bugrca/shared';
import { type ResolvedBugRcaConfig } from './types';

export { ConfigError };

/**
 * Runs a field `parser` on `value` and converts any thrown `ParseError` into a `ConfigError` tagged with `configPath`.
 *
 * @param parser - Value parser function to invoke.
 * @param value - Raw configuration field value.
 * @param fieldPath - Dot-delimited field name used in error messages.
 * @param configPath - Optional config file path attached to any thrown `ConfigError`.
 * @returns The parsed and validated value.
 */
export function runConfigParser<T>(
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
 * Parses a password string without trimming while rejecting empty or whitespace-only values.
 * Throws a `ParseError` if `value` is not a string or is blank after trimming.
 *
 * @param value - Raw password value to validate.
 * @param fieldPath - Dot-delimited field name used in `ParseError` messages.
 * @returns The original untrimmed password string.
 */
export const parseRawPassword: Parser<string> = (value: unknown, fieldPath: string): string => {
    const raw = parseString(value, fieldPath);
    if (raw.trim().length === 0) {
        throw new ParseError(fieldPath, 'non-empty string', value);
    }
    return raw;
};

/**
 * Parses a finite number strictly greater than zero.
 * Throws a `ParseError` if `value` is not a finite number or is less than or equal to zero.
 *
 * @param value - Raw numeric value to validate.
 * @param fieldPath - Dot-delimited field name used in `ParseError` messages.
 * @returns The validated positive finite number.
 */
export const parsePositiveFiniteNumber: Parser<number> = (
    value: unknown,
    fieldPath: string,
): number => {
    const num = parseNumber(value, fieldPath);
    if (num <= 0) {
        throw new ParseError(fieldPath, 'positive finite number', value);
    }
    return num;
};

const parseNonEmptyStringArray = parseArray(parseNonEmptyString);

/**
 * Runs `parser` on an optional configuration field, returning `undefined` immediately when `value` is `undefined`.
 *
 * @param parser - Value parser function to invoke when `value` is defined.
 * @param value - Raw optional configuration field value.
 * @param fieldPath - Dot-delimited field name used in error messages.
 * @param configPath - Optional config file path attached to any thrown `ConfigError`.
 * @returns The parsed value, or `undefined` when `value` is `undefined`.
 */
export function parseOptionalField<T>(
    parser: Parser<T>,
    value: unknown,
    fieldPath: string,
    configPath?: string,
): T | undefined {
    if (value === undefined) {
        return undefined;
    }
    return runConfigParser(parser, value, fieldPath, configPath);
}

/**
 * Validates that a required timeout field is explicitly defined and is a positive finite number.
 * Throws a `ConfigError` when `value` is `undefined` or fails positive-number validation.
 *
 * @param value - Raw timeout value in milliseconds.
 * @param fieldPath - Dot-delimited field name used in error messages.
 * @param configPath - Optional config file path attached to any thrown `ConfigError`.
 * @returns The validated positive timeout in milliseconds.
 */
export function parseRequiredPositiveTimeout(
    value: unknown,
    fieldPath: string,
    configPath?: string,
): number {
    if (value === undefined) {
        throw new ConfigError(`${fieldPath} must be explicitly configured`, configPath);
    }
    return runConfigParser(parsePositiveFiniteNumber, value, fieldPath, configPath);
}

/**
 * Validates and normalizes the `feishu` configuration section, including gateway credentials, allowlists, reconnect/heartbeat timings, and permission approval settings.
 * Throws a `ConfigError` when required fields are missing or invalid, including when permission approval is active without an explicit `timeoutMs`.
 *
 * @param rawFeishu - Raw `config.feishu` value to validate.
 * @param configPath - Optional config file path attached to any thrown `ConfigError`.
 * @returns An object containing the resolved `feishu` config, whether `isApprovalActive`, and the optional `permissionApprovalTimeoutMs`.
 */
export function parseFeishuSection(
    rawFeishu: unknown,
    configPath?: string,
): {
    feishu: ResolvedBugRcaConfig['feishu'];
    isApprovalActive: boolean;
    permissionApprovalTimeoutMs: number | undefined;
} {
    if (!isRecord(rawFeishu)) {
        throw new ConfigError('config.feishu must be an object', configPath);
    }

    const gatewayUrl = runConfigParser(
        parseWebSocketUrl,
        rawFeishu['gatewayUrl'],
        'feishu.gatewayUrl',
        configPath,
    );
    const email = runConfigParser(parseNonEmptyString, rawFeishu['email'], 'feishu.email', configPath);
    const password = runConfigParser(
        parseRawPassword,
        rawFeishu['password'],
        'feishu.password',
        configPath,
    );
    const defaultChatId = runConfigParser(
        parseNonEmptyString,
        rawFeishu['defaultChatId'],
        'feishu.defaultChatId',
        configPath,
    );
    const allowedChatIds = parseOptionalField(
        parseNonEmptyStringArray,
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

    const botOpenId = parseOptionalField(
        parseNonEmptyString,
        rawFeishu['botOpenId'],
        'feishu.botOpenId',
        configPath,
    );
    const reconnectDelayMs = parseOptionalField(
        parsePositiveFiniteNumber,
        rawFeishu['reconnectDelayMs'],
        'feishu.reconnectDelayMs',
        configPath,
    );
    const maxReconnectDelayMs = parseOptionalField(
        parsePositiveFiniteNumber,
        rawFeishu['maxReconnectDelayMs'],
        'feishu.maxReconnectDelayMs',
        configPath,
    );
    const heartbeatIntervalMs = parseOptionalField(
        parsePositiveFiniteNumber,
        rawFeishu['heartbeatIntervalMs'],
        'feishu.heartbeatIntervalMs',
        configPath,
    );
    const heartbeatTimeoutMs = parseOptionalField(
        parsePositiveFiniteNumber,
        rawFeishu['heartbeatTimeoutMs'],
        'feishu.heartbeatTimeoutMs',
        configPath,
    );
    const maxCardMarkdownLength = parseOptionalField(
        parsePositiveFiniteNumber,
        rawFeishu['maxCardMarkdownLength'],
        'feishu.maxCardMarkdownLength',
        configPath,
    );
    const allowedUserIds = parseOptionalField(
        parseNonEmptyStringArray,
        rawFeishu['allowedUserIds'],
        'feishu.allowedUserIds',
        configPath,
    );
    const allowedOpenIds = parseOptionalField(
        parseNonEmptyStringArray,
        rawFeishu['allowedOpenIds'],
        'feishu.allowedOpenIds',
        configPath,
    );

    const rawPermissionApproval = rawFeishu['permissionApproval'];
    if (rawPermissionApproval !== undefined && !isRecord(rawPermissionApproval)) {
        throw new ConfigError('feishu.permissionApproval must be an object when provided', configPath);
    }
    const permissionApprovalEnabled = parseOptionalField(
        parseBoolean,
        rawPermissionApproval?.['enabled'],
        'feishu.permissionApproval.enabled',
        configPath,
    );
    const isApprovalActive = permissionApprovalEnabled !== false;

    let permissionApprovalTimeoutMs: number | undefined;
    if (isApprovalActive) {
        if (rawPermissionApproval === undefined) {
            throw new ConfigError(
                'feishu.permissionApproval.timeoutMs must be explicitly configured unless feishu.permissionApproval.enabled is false',
                configPath,
            );
        }
        permissionApprovalTimeoutMs = parseRequiredPositiveTimeout(
            rawPermissionApproval['timeoutMs'],
            'feishu.permissionApproval.timeoutMs',
            configPath,
        );
    } else {
        permissionApprovalTimeoutMs = parseOptionalField(
            parsePositiveFiniteNumber,
            rawPermissionApproval?.['timeoutMs'],
            'feishu.permissionApproval.timeoutMs',
            configPath,
        );
    }

    const feishu: ResolvedBugRcaConfig['feishu'] = {
        gatewayUrl,
        email,
        password,
        defaultChatId,
    };
    if (allowedChatIds !== undefined) feishu.allowedChatIds = allowedChatIds;
    if (botOpenId !== undefined) feishu.botOpenId = botOpenId;
    if (reconnectDelayMs !== undefined) feishu.reconnectDelayMs = reconnectDelayMs;
    if (maxReconnectDelayMs !== undefined) feishu.maxReconnectDelayMs = maxReconnectDelayMs;
    if (heartbeatIntervalMs !== undefined) feishu.heartbeatIntervalMs = heartbeatIntervalMs;
    if (heartbeatTimeoutMs !== undefined) feishu.heartbeatTimeoutMs = heartbeatTimeoutMs;
    if (maxCardMarkdownLength !== undefined) feishu.maxCardMarkdownLength = maxCardMarkdownLength;
    if (allowedUserIds !== undefined) feishu.allowedUserIds = allowedUserIds;
    if (allowedOpenIds !== undefined) feishu.allowedOpenIds = allowedOpenIds;
    if (rawPermissionApproval !== undefined) {
        const approval: NonNullable<ResolvedBugRcaConfig['feishu']['permissionApproval']> = {};
        if (permissionApprovalEnabled !== undefined) approval.enabled = permissionApprovalEnabled;
        if (permissionApprovalTimeoutMs !== undefined) {
            approval.timeoutMs = permissionApprovalTimeoutMs;
        }
        feishu.permissionApproval = approval;
    }

    return { feishu, isApprovalActive, permissionApprovalTimeoutMs };
}

export { parsePositiveInteger };
