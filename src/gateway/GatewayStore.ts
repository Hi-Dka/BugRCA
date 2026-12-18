import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { type GroupRole } from '../notification';
import {
    StorageClient,
    nullable,
    type StorageConfig,
} from '../storage';
import { asRecord, ParseError, parseEnum, parseNumber, parseString } from '../utils';

function parseInteger(value: unknown, path: string): number {
    const num = parseNumber(value, path);
    if (!Number.isInteger(num)) {
        throw new ParseError(path, 'integer', value);
    }
    return num;
}

const USER_ROLES = ['user', 'admin'] as const;
const USER_STATUSES = ['enabled', 'disabled'] as const;
const BINDING_STATUSES = ['active', 'unbound'] as const;
const GROUP_ROLES = ['owner', 'collaborator'] as const;
const OUTBOUND_SOURCES = ['gateway', 'client'] as const;

const parseNullableString = nullable(parseString);
const parseUserRole = parseEnum(USER_ROLES);
const parseUserStatus = parseEnum(USER_STATUSES);
const parseBindingStatus = parseEnum(BINDING_STATUSES);
const parseGroupRole = parseEnum(GROUP_ROLES);
const parseOutboundSource = parseEnum(OUTBOUND_SOURCES);

export type GatewayUserRole = (typeof USER_ROLES)[number];
export type GatewayUserStatus = (typeof USER_STATUSES)[number];
export type GroupBindingStatus = (typeof BINDING_STATUSES)[number];
export type OutboundMessageSource = (typeof OUTBOUND_SOURCES)[number];

export interface GatewayUserRecord {
    id: number;
    email: string;
    passwordHash: string;
    feishuOpenId?: string;
    feishuUserId?: string;
    role: GatewayUserRole;
    status: GatewayUserStatus;
    createdAt: string;
    updatedAt: string;
}

export interface ClaimTokenRecord {
    token: string;
    email: string;
    maxUses: number;
    usedCount: number;
    claimedByOpenId?: string;
    createdBy: string;
    expiresAt: string;
    createdAt: string;
    lastUsedAt?: string;
}

export interface GroupBindingRecord {
    chatId: string;
    email: string;
    ownerOpenId: string;
    ownerUserId?: string;
    status: GroupBindingStatus;
    createdAt: string;
    updatedAt: string;
}

export interface GroupMemberRecord {
    chatId: string;
    openId: string;
    userId?: string;
    displayName?: string;
    role: GroupRole;
    addedByOpenId?: string;
    createdAt: string;
    updatedAt: string;
}

export interface OutboundMessageRecord {
    messageId: string;
    chatId: string;
    rootId?: string;
    threadId?: string;
    email: string;
    clientId?: string;
    source: OutboundMessageSource;
    createdAt: string;
}

export type RedeemClaimResult =
    | {
          ok: true;
          binding: GroupBindingRecord;
          claimToken: ClaimTokenRecord;
          remainingUses: number;
      }
    | {
          ok: false;
          reason:
              | 'not_found'
              | 'expired'
              | 'exhausted'
              | 'open_id_mismatch'
              | 'user_disabled'
              | 'group_already_bound';
          existingEmail?: string;
          claimToken?: ClaimTokenRecord;
      };

const SCHEMA_SQL = `
DROP INDEX IF EXISTS idx_registration_requests_pending_open_id;
DROP TABLE IF EXISTS registration_requests;
DROP TABLE IF EXISTS feishu_visitors;

CREATE TABLE IF NOT EXISTS gateway_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    feishu_open_id TEXT UNIQUE,
    feishu_user_id TEXT,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'disabled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS claim_tokens (
    token TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    max_uses INTEGER NOT NULL DEFAULT 2 CHECK (max_uses > 0),
    used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
    claimed_by_open_id TEXT,
    created_by TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_claim_tokens_email ON claim_tokens (email);

CREATE TABLE IF NOT EXISTS group_bindings (
    chat_id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    owner_open_id TEXT NOT NULL,
    owner_user_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unbound')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_bindings_email_status
    ON group_bindings (email, status);

CREATE TABLE IF NOT EXISTS group_members (
    chat_id TEXT NOT NULL,
    open_id TEXT NOT NULL,
    user_id TEXT,
    display_name TEXT,
    role TEXT NOT NULL CHECK (role IN ('owner', 'collaborator')),
    added_by_open_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (chat_id, open_id)
);

CREATE INDEX IF NOT EXISTS idx_group_members_open_id ON group_members (open_id);

CREATE TABLE IF NOT EXISTS outbound_messages (
    message_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    root_id TEXT,
    thread_id TEXT,
    email TEXT NOT NULL,
    client_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('gateway', 'client')),
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbound_messages_chat_id ON outbound_messages (chat_id);
CREATE INDEX IF NOT EXISTS idx_outbound_messages_root_id ON outbound_messages (root_id);
CREATE INDEX IF NOT EXISTS idx_outbound_messages_thread_id ON outbound_messages (thread_id);
`;

export function normalizeGatewayEmail(email: string): string {
    return email.trim().toLowerCase();
}

export function hashGatewayPassword(password: string): string {
    if (password.length === 0) {
        throw new Error('Password must not be empty');
    }
    const salt = randomBytes(16).toString('hex');
    const derived = scryptSync(password, salt, 64).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

export function verifyGatewayPassword(password: string, storedHash: string): boolean {
    if (!password || !storedHash) {
        return false;
    }
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
        return false;
    }
    const salt = parts[1];
    const hashHex = parts[2];
    if (!salt || !hashHex || hashHex.length % 2 !== 0) {
        return false;
    }
    try {
        const expected = Buffer.from(hashHex, 'hex');
        const actual = scryptSync(password, salt, expected.length);
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
        return false;
    }
}

export function generateRandomPassword(): string {
    return randomBytes(9).toString('base64url');
}

export function generateClaimTokenCode(): string {
    return `clm_${randomBytes(9).toString('base64url')}`;
}

function parseUserRow(row: unknown, path: string): GatewayUserRecord {
    const rec = asRecord(row, path);
    const feishuOpenId = parseNullableString(rec['feishu_open_id'], `${path}.feishu_open_id`);
    const feishuUserId = parseNullableString(rec['feishu_user_id'], `${path}.feishu_user_id`);
    return {
        id: parseInteger(rec['id'], `${path}.id`),
        email: parseString(rec['email'], `${path}.email`),
        passwordHash: parseString(rec['password_hash'], `${path}.password_hash`),
        ...(feishuOpenId !== null && { feishuOpenId }),
        ...(feishuUserId !== null && { feishuUserId }),
        role: parseUserRole(rec['role'], `${path}.role`),
        status: parseUserStatus(rec['status'], `${path}.status`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
        updatedAt: parseString(rec['updated_at'], `${path}.updated_at`),
    };
}

function parseClaimTokenRow(row: unknown, path: string): ClaimTokenRecord {
    const rec = asRecord(row, path);
    const claimedByOpenId = parseNullableString(
        rec['claimed_by_open_id'],
        `${path}.claimed_by_open_id`,
    );
    const lastUsedAt = parseNullableString(rec['last_used_at'], `${path}.last_used_at`);
    return {
        token: parseString(rec['token'], `${path}.token`),
        email: parseString(rec['email'], `${path}.email`),
        maxUses: parseInteger(rec['max_uses'], `${path}.max_uses`),
        usedCount: parseInteger(rec['used_count'], `${path}.used_count`),
        ...(claimedByOpenId !== null && { claimedByOpenId }),
        createdBy: parseString(rec['created_by'], `${path}.created_by`),
        expiresAt: parseString(rec['expires_at'], `${path}.expires_at`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
        ...(lastUsedAt !== null && { lastUsedAt }),
    };
}

function parseGroupBindingRow(row: unknown, path: string): GroupBindingRecord {
    const rec = asRecord(row, path);
    const ownerUserId = parseNullableString(rec['owner_user_id'], `${path}.owner_user_id`);
    return {
        chatId: parseString(rec['chat_id'], `${path}.chat_id`),
        email: parseString(rec['email'], `${path}.email`),
        ownerOpenId: parseString(rec['owner_open_id'], `${path}.owner_open_id`),
        ...(ownerUserId !== null && { ownerUserId }),
        status: parseBindingStatus(rec['status'], `${path}.status`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
        updatedAt: parseString(rec['updated_at'], `${path}.updated_at`),
    };
}

function parseGroupMemberRow(row: unknown, path: string): GroupMemberRecord {
    const rec = asRecord(row, path);
    const userId = parseNullableString(rec['user_id'], `${path}.user_id`);
    const displayName = parseNullableString(rec['display_name'], `${path}.display_name`);
    const addedByOpenId = parseNullableString(rec['added_by_open_id'], `${path}.added_by_open_id`);
    return {
        chatId: parseString(rec['chat_id'], `${path}.chat_id`),
        openId: parseString(rec['open_id'], `${path}.open_id`),
        ...(userId !== null && { userId }),
        ...(displayName !== null && { displayName }),
        role: parseGroupRole(rec['role'], `${path}.role`),
        ...(addedByOpenId !== null && { addedByOpenId }),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
        updatedAt: parseString(rec['updated_at'], `${path}.updated_at`),
    };
}

function parseOutboundMessageRow(row: unknown, path: string): OutboundMessageRecord {
    const rec = asRecord(row, path);
    const rootId = parseNullableString(rec['root_id'], `${path}.root_id`);
    const threadId = parseNullableString(rec['thread_id'], `${path}.thread_id`);
    const clientId = parseNullableString(rec['client_id'], `${path}.client_id`);
    return {
        messageId: parseString(rec['message_id'], `${path}.message_id`),
        chatId: parseString(rec['chat_id'], `${path}.chat_id`),
        ...(rootId !== null && { rootId }),
        ...(threadId !== null && { threadId }),
        email: parseString(rec['email'], `${path}.email`),
        ...(clientId !== null && { clientId }),
        source: parseOutboundSource(rec['source'], `${path}.source`),
        createdAt: parseString(rec['created_at'], `${path}.created_at`),
    };
}

/**
 * SQLite persistence backing the enterprise-internal Feishu Proxy Gateway's control plane.
 */
export class GatewayStore extends StorageClient {
    constructor(config: StorageConfig) {
        super(config);
        this.exec(SCHEMA_SQL);
    }

    createUser(input: {
        email: string;
        password: string;
        feishuOpenId?: string | undefined;
        feishuUserId?: string | undefined;
        role?: GatewayUserRole | undefined;
        now?: string | undefined;
    }): GatewayUserRecord {
        const email = normalizeGatewayEmail(input.email);
        const now = input.now ?? new Date().toISOString();
        const passwordHash = hashGatewayPassword(input.password);
        const role = input.role ?? 'user';
        const openId = input.feishuOpenId?.trim() || null;
        const userId = input.feishuUserId?.trim() || null;

        const res = this.run(
            `INSERT INTO gateway_users (
                email, password_hash, feishu_open_id, feishu_user_id, role, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'enabled', ?, ?)`,
            [email, passwordHash, openId, userId, role, now, now],
        );
        const created = this.getUserById(Number(res.lastInsertRowid));
        if (!created) {
            throw new Error(`Failed loading newly created user ${email}`);
        }
        return created;
    }

    getUserById(id: number): GatewayUserRecord | undefined {
        return this.queryOne('gateway_users', parseUserRow, { id });
    }

    getUserByEmail(email: string): GatewayUserRecord | undefined {
        return this.queryOne('gateway_users', parseUserRow, {
            email: normalizeGatewayEmail(email),
        });
    }

    getUserByOpenId(openId: string): GatewayUserRecord | undefined {
        const normalized = openId.trim();
        if (!normalized) {
            return undefined;
        }
        return this.queryOne('gateway_users', parseUserRow, { feishu_open_id: normalized });
    }

    listUsers(): GatewayUserRecord[] {
        return this.query('gateway_users', parseUserRow, {
            orderBy: { id: 'ASC' },
        });
    }

    authenticateUser(email: string, password: string): GatewayUserRecord | undefined {
        const user = this.getUserByEmail(email);
        if (!user || user.status !== 'enabled') {
            return undefined;
        }
        return verifyGatewayPassword(password, user.passwordHash) ? user : undefined;
    }

    updateUserPassword(email: string, newPassword: string, now?: string): GatewayUserRecord | undefined {
        const normalized = normalizeGatewayEmail(email);
        const passwordHash = hashGatewayPassword(newPassword);
        const updatedAt = now ?? new Date().toISOString();
        const res = this.run(
            `UPDATE gateway_users SET password_hash = ?, updated_at = ? WHERE email = ?`,
            [passwordHash, updatedAt, normalized],
        );
        return res.changes > 0 ? this.getUserByEmail(normalized) : undefined;
    }

    setUserStatus(
        email: string,
        status: GatewayUserStatus,
        now?: string,
    ): GatewayUserRecord | undefined {
        const normalized = normalizeGatewayEmail(email);
        const updatedAt = now ?? new Date().toISOString();
        const res = this.run(
            `UPDATE gateway_users SET status = ?, updated_at = ? WHERE email = ?`,
            [status, updatedAt, normalized],
        );
        return res.changes > 0 ? this.getUserByEmail(normalized) : undefined;
    }

    bindUserFeishuOpenId(
        email: string,
        openId: string,
        userId?: string,
        now?: string,
    ): GatewayUserRecord | undefined {
        const normalizedEmail = normalizeGatewayEmail(email);
        const normalizedOpenId = openId.trim();
        if (!normalizedOpenId) {
            return undefined;
        }
        const updatedAt = now ?? new Date().toISOString();
        this.run(
            `UPDATE gateway_users
             SET feishu_open_id = ?, feishu_user_id = COALESCE(feishu_user_id, ?), updated_at = ?
             WHERE email = ?`,
            [normalizedOpenId, userId?.trim() || null, updatedAt, normalizedEmail],
        );
        return this.getUserByEmail(normalizedEmail);
    }

    createClaimToken(input: {
        email: string;
        ttlMs: number;
        maxUses?: number | undefined;
        createdBy: string;
        nowMs?: number | undefined;
        token?: string | undefined;
    }): ClaimTokenRecord {
        const email = normalizeGatewayEmail(input.email);
        const nowMs = input.nowMs ?? Date.now();
        const createdAt = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + input.ttlMs).toISOString();
        const maxUses = input.maxUses ?? 2;
        const token = input.token?.trim() || generateClaimTokenCode();

        this.run(
            `INSERT INTO claim_tokens (
                token, email, max_uses, used_count, created_by, expires_at, created_at
            ) VALUES (?, ?, ?, 0, ?, ?, ?)`,
            [token, email, maxUses, input.createdBy.trim(), expiresAt, createdAt],
        );

        const created = this.getClaimToken(token);
        if (!created) {
            throw new Error(`Failed loading claim token ${token}`);
        }
        return created;
    }

    getClaimToken(token: string): ClaimTokenRecord | undefined {
        return this.queryOne('claim_tokens', parseClaimTokenRow, { token: token.trim() });
    }

    redeemClaimToken(input: {
        token: string;
        chatId: string;
        openId: string;
        userId?: string | undefined;
        displayName?: string | undefined;
        nowMs?: number | undefined;
    }): RedeemClaimResult {
        const tokenValue = input.token.trim();
        const chatId = input.chatId.trim();
        const openId = input.openId.trim();
        const userId = input.userId?.trim() || undefined;
        const displayName = input.displayName?.trim() || undefined;
        const nowMs = input.nowMs ?? Date.now();
        const nowIso = new Date(nowMs).toISOString();

        return this.transaction(() => {
            const claimToken = this.getClaimToken(tokenValue);
            if (!claimToken) {
                return { ok: false, reason: 'not_found' };
            }

            const user = this.getUserByEmail(claimToken.email);
            if (!user || user.status !== 'enabled') {
                return { ok: false, reason: 'user_disabled', claimToken };
            }

            const expiresAtMs = Date.parse(claimToken.expiresAt);
            if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
                return { ok: false, reason: 'expired', claimToken };
            }

            if (claimToken.usedCount >= claimToken.maxUses) {
                return { ok: false, reason: 'exhausted', claimToken };
            }

            if (claimToken.claimedByOpenId !== undefined && claimToken.claimedByOpenId !== openId) {
                return { ok: false, reason: 'open_id_mismatch', claimToken };
            }
            if (user.feishuOpenId !== undefined && user.feishuOpenId !== openId) {
                return { ok: false, reason: 'open_id_mismatch', claimToken };
            }

            const existingBinding = this.getGroupBinding(chatId);
            if (
                existingBinding &&
                (existingBinding.email !== user.email || existingBinding.ownerOpenId !== openId)
            ) {
                return {
                    ok: false,
                    reason: 'group_already_bound',
                    existingEmail: existingBinding.email,
                    claimToken,
                };
            }

            this.run(
                `UPDATE claim_tokens
                 SET used_count = used_count + 1,
                     claimed_by_open_id = COALESCE(claimed_by_open_id, ?),
                     last_used_at = ?
                 WHERE token = ?`,
                [openId, nowIso, tokenValue],
            );

            if (user.feishuOpenId === undefined) {
                const openIdOwner = this.getUserByOpenId(openId);
                if (!openIdOwner) {
                    this.bindUserFeishuOpenId(user.email, openId, userId, nowIso);
                }
            }

            this.run(
                `INSERT INTO group_bindings (
                    chat_id, email, owner_open_id, owner_user_id, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'active', ?, ?)
                ON CONFLICT(chat_id) DO UPDATE SET
                    email = excluded.email,
                    owner_open_id = excluded.owner_open_id,
                    owner_user_id = COALESCE(excluded.owner_user_id, group_bindings.owner_user_id),
                    status = 'active',
                    updated_at = excluded.updated_at`,
                [chatId, user.email, openId, userId ?? null, nowIso, nowIso],
            );

            this.run(
                `INSERT INTO group_members (
                    chat_id, open_id, user_id, display_name, role, added_by_open_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'owner', ?, ?, ?)
                ON CONFLICT(chat_id, open_id) DO UPDATE SET
                    user_id = COALESCE(excluded.user_id, group_members.user_id),
                    display_name = COALESCE(excluded.display_name, group_members.display_name),
                    role = 'owner',
                    updated_at = excluded.updated_at`,
                [chatId, openId, userId ?? null, displayName ?? null, openId, nowIso, nowIso],
            );

            const updatedToken = this.getClaimToken(tokenValue)!;
            const binding = this.getGroupBinding(chatId)!;
            return {
                ok: true,
                binding,
                claimToken: updatedToken,
                remainingUses: Math.max(0, updatedToken.maxUses - updatedToken.usedCount),
            };
        });
    }

    getGroupBinding(chatId: string): GroupBindingRecord | undefined {
        return this.querySql(
            `SELECT * FROM group_bindings WHERE chat_id = ? AND status = 'active' LIMIT 1`,
            parseGroupBindingRow,
            [chatId.trim()],
        )[0];
    }

    listGroupBindings(options?: { email?: string | undefined; includeUnbound?: boolean | undefined }): GroupBindingRecord[] {
        const clauses: string[] = [];
        const params: string[] = [];
        if (!options?.includeUnbound) {
            clauses.push(`status = 'active'`);
        }
        if (options?.email) {
            clauses.push(`email = ?`);
            params.push(normalizeGatewayEmail(options.email));
        }
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        return this.querySql(
            `SELECT * FROM group_bindings ${whereSql} ORDER BY updated_at DESC`,
            parseGroupBindingRow,
            params,
        );
    }

    unbindGroup(chatId: string, now?: string): boolean {
        const normalizedChatId = chatId.trim();
        const nowIso = now ?? new Date().toISOString();
        return this.transaction(() => {
            const res = this.run(
                `UPDATE group_bindings SET status = 'unbound', updated_at = ? WHERE chat_id = ? AND status = 'active'`,
                [nowIso, normalizedChatId],
            );
            this.run(`DELETE FROM group_members WHERE chat_id = ?`, [normalizedChatId]);
            return Number(res.changes) > 0;
        });
    }

    addGroupMember(input: {
        chatId: string;
        openId: string;
        userId?: string | undefined;
        displayName?: string | undefined;
        addedByOpenId: string;
        now?: string | undefined;
    }): { ok: true; member: GroupMemberRecord } | { ok: false; reason: 'unbound_group' | 'already_owner' } {
        const chatId = input.chatId.trim();
        const openId = input.openId.trim();
        const nowIso = input.now ?? new Date().toISOString();

        return this.transaction(() => {
            const binding = this.getGroupBinding(chatId);
            if (!binding) {
                return { ok: false, reason: 'unbound_group' };
            }
            if (binding.ownerOpenId === openId) {
                return { ok: false, reason: 'already_owner' };
            }

            this.run(
                `INSERT INTO group_members (
                    chat_id, open_id, user_id, display_name, role, added_by_open_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'collaborator', ?, ?, ?)
                ON CONFLICT(chat_id, open_id) DO UPDATE SET
                    user_id = COALESCE(excluded.user_id, group_members.user_id),
                    display_name = COALESCE(excluded.display_name, group_members.display_name),
                    role = 'collaborator',
                    added_by_open_id = excluded.added_by_open_id,
                    updated_at = excluded.updated_at`,
                [
                    chatId,
                    openId,
                    input.userId?.trim() || null,
                    input.displayName?.trim() || null,
                    input.addedByOpenId.trim(),
                    nowIso,
                    nowIso,
                ],
            );

            const member = this.getGroupMember(chatId, openId)!;
            return { ok: true, member };
        });
    }

    removeGroupMember(
        chatId: string,
        openId: string,
    ): { ok: true } | { ok: false; reason: 'unbound_group' | 'cannot_remove_owner' | 'not_found' } {
        const normalizedChatId = chatId.trim();
        const normalizedOpenId = openId.trim();
        return this.transaction(() => {
            const binding = this.getGroupBinding(normalizedChatId);
            if (!binding) {
                return { ok: false, reason: 'unbound_group' };
            }
            if (binding.ownerOpenId === normalizedOpenId) {
                return { ok: false, reason: 'cannot_remove_owner' };
            }
            const res = this.run(
                `DELETE FROM group_members WHERE chat_id = ? AND open_id = ?`,
                [normalizedChatId, normalizedOpenId],
            );
            return Number(res.changes) > 0 ? { ok: true } : { ok: false, reason: 'not_found' };
        });
    }

    getGroupMember(chatId: string, openId: string): GroupMemberRecord | undefined {
        return this.queryOne('group_members', parseGroupMemberRow, {
            chat_id: chatId.trim(),
            open_id: openId.trim(),
        });
    }

    getGroupMemberRole(chatId: string, openId: string): GroupRole | undefined {
        const normalizedChatId = chatId.trim();
        const normalizedOpenId = openId.trim();
        const binding = this.getGroupBinding(normalizedChatId);
        if (!binding) {
            return undefined;
        }
        if (binding.ownerOpenId === normalizedOpenId) {
            return 'owner';
        }
        return this.getGroupMember(normalizedChatId, normalizedOpenId)?.role;
    }

    listGroupMembers(chatId: string): GroupMemberRecord[] {
        return this.querySql(
            `SELECT * FROM group_members WHERE chat_id = ?
             ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END ASC, created_at ASC`,
            parseGroupMemberRow,
            [chatId.trim()],
        );
    }

    recordOutboundMessage(input: {
        messageId: string;
        chatId: string;
        rootId?: string | undefined;
        threadId?: string | undefined;
        email: string;
        clientId?: string | undefined;
        source: OutboundMessageSource;
        now?: string | undefined;
    }): OutboundMessageRecord {
        const messageId = input.messageId.trim();
        const now = input.now ?? new Date().toISOString();
        this.run(
            `INSERT INTO outbound_messages (
                message_id, chat_id, root_id, thread_id, email, client_id, source, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(message_id) DO UPDATE SET
                chat_id = excluded.chat_id,
                root_id = COALESCE(excluded.root_id, outbound_messages.root_id),
                thread_id = COALESCE(excluded.thread_id, outbound_messages.thread_id),
                email = excluded.email,
                client_id = COALESCE(excluded.client_id, outbound_messages.client_id),
                source = excluded.source`,
            [
                messageId,
                input.chatId.trim(),
                input.rootId?.trim() || null,
                input.threadId?.trim() || null,
                normalizeGatewayEmail(input.email),
                input.clientId?.trim() || null,
                input.source,
                now,
            ],
        );
        return this.findOutboundMessage(messageId)!;
    }

    findOutboundMessage(messageId: string): OutboundMessageRecord | undefined {
        return this.queryOne('outbound_messages', parseOutboundMessageRow, {
            message_id: messageId.trim(),
        });
    }

    findOutboundMessageForReply(query: {
        parentId?: string | undefined;
        rootId?: string | undefined;
        threadId?: string | undefined;
    }): OutboundMessageRecord | undefined {
        if (query.parentId?.trim()) {
            const byParent = this.findOutboundMessage(query.parentId);
            if (byParent) {
                return byParent;
            }
        }
        if (query.rootId?.trim()) {
            const byRoot = this.querySql(
                `SELECT * FROM outbound_messages WHERE message_id = ? OR root_id = ? ORDER BY created_at DESC LIMIT 1`,
                parseOutboundMessageRow,
                [query.rootId.trim(), query.rootId.trim()],
            )[0];
            if (byRoot) {
                return byRoot;
            }
        }
        if (query.threadId?.trim()) {
            return this.querySql(
                `SELECT * FROM outbound_messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`,
                parseOutboundMessageRow,
                [query.threadId.trim()],
            )[0];
        }
        return undefined;
    }
}
