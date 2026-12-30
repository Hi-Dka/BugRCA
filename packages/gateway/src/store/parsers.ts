import { nullable, parseSqliteInteger } from '@bugrca/shared';
import { asRecord, parseEnum, parseString } from '@bugrca/shared';
import {
    BINDING_STATUSES,
    GROUP_ROLES,
    OUTBOUND_SOURCES,
    USER_ROLES,
    USER_STATUSES,
    type ClaimTokenRecord,
    type GatewayUserRecord,
    type GroupBindingRecord,
    type GroupMemberRecord,
    type OutboundMessageRecord,
} from './types';

const parseNullableString = nullable(parseString);
const parseUserRole = parseEnum(USER_ROLES);
const parseUserStatus = parseEnum(USER_STATUSES);
const parseBindingStatus = parseEnum(BINDING_STATUSES);
const parseGroupRole = parseEnum(GROUP_ROLES);
const parseOutboundSource = parseEnum(OUTBOUND_SOURCES);

/**
 * Parses and validates a raw SQLite row from `gateway_users` into a typed `GatewayUserRecord`.
 *
 * @param row - Raw database row object returned by SQLite.
 * @param path - Dot-delimited context path used in thrown `ParseError` messages.
 * @returns The validated `GatewayUserRecord` with optional Feishu IDs omitted when `null`.
 */
export function parseUserRow(row: unknown, path: string): GatewayUserRecord {
    const rec = asRecord(row, path);
    const feishuOpenId = parseNullableString(rec['feishu_open_id'], `${path}.feishu_open_id`);
    const feishuUserId = parseNullableString(rec['feishu_user_id'], `${path}.feishu_user_id`);
    const record: GatewayUserRecord = {
        id: parseSqliteInteger(rec['id'], `${path}.id`),
        email: parseString(rec['email'], `${path}.email`),
        passwordHash: parseString(rec['password_hash'], `${path}.password_hash`),
        role: parseUserRole(rec['role'], `${path}.role`),
        status: parseUserStatus(rec['status'], `${path}.status`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
        updatedAt: parseString(rec['updated_at'], `${path}.updated_at`),
    };
    if (feishuOpenId !== null) record.feishuOpenId = feishuOpenId;
    if (feishuUserId !== null) record.feishuUserId = feishuUserId;
    return record;
}

/**
 * Parses and validates a raw SQLite row from `claim_tokens` into a typed `ClaimTokenRecord`.
 *
 * @param row - Raw database row object returned by SQLite.
 * @param path - Dot-delimited context path used in thrown `ParseError` messages.
 * @returns The validated `ClaimTokenRecord` with optional claim metadata omitted when `null`.
 */
export function parseClaimTokenRow(row: unknown, path: string): ClaimTokenRecord {
    const rec = asRecord(row, path);
    const claimedByOpenId = parseNullableString(
        rec['claimed_by_open_id'],
        `${path}.claimed_by_open_id`,
    );
    const lastUsedAt = parseNullableString(rec['last_used_at'], `${path}.last_used_at`);
    const record: ClaimTokenRecord = {
        token: parseString(rec['token'], `${path}.token`),
        email: parseString(rec['email'], `${path}.email`),
        maxUses: parseSqliteInteger(rec['max_uses'], `${path}.max_uses`),
        usedCount: parseSqliteInteger(rec['used_count'], `${path}.used_count`),
        createdBy: parseString(rec['created_by'], `${path}.created_by`),
        expiresAt: parseString(rec['expires_at'], `${path}.expires_at`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
    };
    if (claimedByOpenId !== null) record.claimedByOpenId = claimedByOpenId;
    if (lastUsedAt !== null) record.lastUsedAt = lastUsedAt;
    return record;
}

/**
 * Parses and validates a raw SQLite row from `group_bindings` into a typed `GroupBindingRecord`.
 *
 * @param row - Raw database row object returned by SQLite.
 * @param path - Dot-delimited context path used in thrown `ParseError` messages.
 * @returns The validated `GroupBindingRecord` with optional `ownerUserId` omitted when `null`.
 */
export function parseGroupBindingRow(row: unknown, path: string): GroupBindingRecord {
    const rec = asRecord(row, path);
    const ownerUserId = parseNullableString(rec['owner_user_id'], `${path}.owner_user_id`);
    const record: GroupBindingRecord = {
        chatId: parseString(rec['chat_id'], `${path}.chat_id`),
        email: parseString(rec['email'], `${path}.email`),
        ownerOpenId: parseString(rec['owner_open_id'], `${path}.owner_open_id`),
        status: parseBindingStatus(rec['status'], `${path}.status`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
        updatedAt: parseString(rec['updated_at'], `${path}.updated_at`),
    };
    if (ownerUserId !== null) record.ownerUserId = ownerUserId;
    return record;
}

/**
 * Parses and validates a raw SQLite row from `group_members` into a typed `GroupMemberRecord`.
 *
 * @param row - Raw database row object returned by SQLite.
 * @param path - Dot-delimited context path used in thrown `ParseError` messages.
 * @returns The validated `GroupMemberRecord` with optional profile fields omitted when `null`.
 */
export function parseGroupMemberRow(row: unknown, path: string): GroupMemberRecord {
    const rec = asRecord(row, path);
    const userId = parseNullableString(rec['user_id'], `${path}.user_id`);
    const displayName = parseNullableString(rec['display_name'], `${path}.display_name`);
    const addedByOpenId = parseNullableString(
        rec['added_by_open_id'],
        `${path}.added_by_open_id`,
    );
    const record: GroupMemberRecord = {
        chatId: parseString(rec['chat_id'], `${path}.chat_id`),
        openId: parseString(rec['open_id'], `${path}.open_id`),
        role: parseGroupRole(rec['role'], `${path}.role`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
        updatedAt: parseString(rec['updated_at'], `${path}.updated_at`),
    };
    if (userId !== null) record.userId = userId;
    if (displayName !== null) record.displayName = displayName;
    if (addedByOpenId !== null) record.addedByOpenId = addedByOpenId;
    return record;
}

/**
 * Parses and validates a raw SQLite row from `outbound_messages` into a typed `OutboundMessageRecord`.
 *
 * @param row - Raw database row object returned by SQLite.
 * @param path - Dot-delimited context path used in thrown `ParseError` messages.
 * @returns The validated `OutboundMessageRecord` with optional routing IDs omitted when `null`.
 */
export function parseOutboundMessageRow(row: unknown, path: string): OutboundMessageRecord {
    const rec = asRecord(row, path);
    const rootId = parseNullableString(rec['root_id'], `${path}.root_id`);
    const threadId = parseNullableString(rec['thread_id'], `${path}.thread_id`);
    const clientId = parseNullableString(rec['client_id'], `${path}.client_id`);
    const record: OutboundMessageRecord = {
        messageId: parseString(rec['message_id'], `${path}.message_id`),
        chatId: parseString(rec['chat_id'], `${path}.chat_id`),
        email: parseString(rec['email'], `${path}.email`),
        source: parseOutboundSource(rec['source'], `${path}.source`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
    };
    if (rootId !== null) record.rootId = rootId;
    if (threadId !== null) record.threadId = threadId;
    if (clientId !== null) record.clientId = clientId;
    return record;
}
