import { type GroupRole } from '@bugrca/shared';
import { StorageClient, type StorageConfig } from '@bugrca/shared';
import { executeClaimRedemption, type RedeemClaimInput } from './claimRedemption';
import {
    generateClaimTokenCode,
    hashGatewayPassword,
    normalizeGatewayEmail,
    verifyGatewayPassword,
} from './crypto';
import {
    parseClaimTokenRow,
    parseGroupBindingRow,
    parseGroupMemberRow,
    parseOutboundMessageRow,
    parseUserRow,
} from './parsers';
import { GATEWAY_MIGRATIONS } from './schema';
import {
    type ClaimTokenRecord,
    type GatewayUserRecord,
    type GatewayUserRole,
    type GatewayUserStatus,
    type GroupBindingRecord,
    type GroupMemberRecord,
    type OutboundMessageRecord,
    type OutboundMessageSource,
    type RedeemClaimResult,
} from './types';

/**
 * SQLite-backed persistence layer for the Feishu gateway, managing user accounts, claim tokens, group bindings, group members, and outbound message routing records.
 */
export class GatewayStore extends StorageClient {
    /**
     * Opens the underlying SQLite database and applies pending `PRAGMA user_version` gateway schema migrations.
     *
     * @param config - SQLite storage configuration specifying the database path and options.
     */
    constructor(config: StorageConfig) {
        super(config);
        this.migrate(GATEWAY_MIGRATIONS);
    }

    /**
     * Inserts a new enabled gateway user with a salted scrypt password hash and normalized email.
     * Throws an `Error` if the password is empty, the email or Feishu open ID violates uniqueness, or the inserted row cannot be reloaded.
     *
     * @param input - User creation parameters including `email`, `password`, and optional Feishu IDs, `role`, and `now` timestamp.
     * @returns The newly created `GatewayUserRecord`.
     */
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

    /**
     * Looks up a gateway user record by its numeric primary key ID.
     *
     * @param id - Numeric user ID in `gateway_users`.
     * @returns The matching `GatewayUserRecord`, or `undefined` if not found.
     */
    getUserById(id: number): GatewayUserRecord | undefined {
        return this.queryOne('gateway_users', parseUserRow, { id });
    }

    /**
     * Looks up a gateway user record by normalized email address.
     *
     * @param email - User email address (trimmed and lowercased before querying).
     * @returns The matching `GatewayUserRecord`, or `undefined` if not found.
     */
    getUserByEmail(email: string): GatewayUserRecord | undefined {
        return this.queryOne('gateway_users', parseUserRow, {
            email: normalizeGatewayEmail(email),
        });
    }

    /**
     * Looks up a gateway user record by its bound Feishu `open_id`.
     *
     * @param openId - Feishu open ID to search for; blank strings return `undefined` without querying.
     * @returns The matching `GatewayUserRecord`, or `undefined` if blank or not found.
     */
    getUserByOpenId(openId: string): GatewayUserRecord | undefined {
        const normalized = openId.trim();
        if (!normalized) {
            return undefined;
        }
        return this.queryOne('gateway_users', parseUserRow, { feishu_open_id: normalized });
    }

    /**
     * Lists all gateway user accounts ordered by ascending numeric ID.
     *
     * @returns An array of all `GatewayUserRecord` entries.
     */
    listUsers(): GatewayUserRecord[] {
        return this.query('gateway_users', parseUserRow, {
            orderBy: { id: 'ASC' },
        });
    }

    /**
     * Authenticates a gateway user by verifying that the account exists, is `enabled`, and matches the provided password.
     *
     * @param email - User email address to look up.
     * @param password - Plaintext password to verify against the stored hash.
     * @returns The authenticated `GatewayUserRecord` if valid and enabled; otherwise `undefined`.
     */
    authenticateUser(email: string, password: string): GatewayUserRecord | undefined {
        const user = this.getUserByEmail(email);
        if (!user || user.status !== 'enabled') {
            return undefined;
        }
        return verifyGatewayPassword(password, user.passwordHash) ? user : undefined;
    }

    /**
     * Updates the stored password hash for an existing gateway user identified by email.
     *
     * @param email - Email address of the user to update.
     * @param newPassword - New non-empty plaintext password to hash and store.
     * @param now - Optional ISO timestamp for `updated_at`; defaults to the current time.
     * @returns The updated `GatewayUserRecord`, or `undefined` if no user matched `email`.
     */
    updateUserPassword(
        email: string,
        newPassword: string,
        now?: string,
    ): GatewayUserRecord | undefined {
        const normalized = normalizeGatewayEmail(email);
        const passwordHash = hashGatewayPassword(newPassword);
        const updatedAt = now ?? new Date().toISOString();
        const res = this.run(
            `UPDATE gateway_users SET password_hash = ?, updated_at = ? WHERE email = ?`,
            [passwordHash, updatedAt, normalized],
        );
        return res.changes > 0 ? this.getUserByEmail(normalized) : undefined;
    }

    /**
     * Updates the enabled/disabled status for an existing gateway user identified by email.
     *
     * @param email - Email address of the user to update.
     * @param status - Target account status (`enabled` or `disabled`).
     * @param now - Optional ISO timestamp for `updated_at`; defaults to the current time.
     * @returns The updated `GatewayUserRecord`, or `undefined` if no user matched `email`.
     */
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

    /**
     * Associates a Feishu `open_id` (and optionally a `user_id` if not already set) with a gateway user account.
     *
     * @param email - Email address of the user to bind.
     * @param openId - Feishu open ID to bind; blank strings return `undefined` without updating.
     * @param userId - Optional Feishu user ID to record when not already populated.
     * @param now - Optional ISO timestamp for `updated_at`; defaults to the current time.
     * @returns The updated `GatewayUserRecord`, or `undefined` if `openId` is blank or the user does not exist.
     */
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

    /**
     * Creates and persists a new TTL-limited claim token for binding Feishu group chats to a user's email.
     * Defaults `maxUses` to `2` and generates a random `clm_`-prefixed token when `input.token` is omitted.
     *
     * @param input - Claim token creation parameters including `email`, `ttlMs`, `createdBy`, and optional `maxUses`, `nowMs`, and `token`.
     * @returns The newly created `ClaimTokenRecord`.
     */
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

    /**
     * Looks up a claim token record by its trimmed token code.
     *
     * @param token - Claim token code to look up.
     * @returns The matching `ClaimTokenRecord`, or `undefined` if not found.
     */
    getClaimToken(token: string): ClaimTokenRecord | undefined {
        return this.queryOne('claim_tokens', parseClaimTokenRow, { token: token.trim() });
    }

    /**
     * Atomically validates and redeems a claim token to bind a Feishu group chat to the token's user account.
     *
     * @param input - Claim redemption parameters including `token`, `chatId`, `openId`, and optional `userId`, `displayName`, and `nowMs`.
     * @returns A `RedeemClaimResult` describing either the resulting binding and remaining uses or the failure reason.
     */
    redeemClaimToken(input: RedeemClaimInput): RedeemClaimResult {
        return executeClaimRedemption(this, input);
    }

    /**
     * Looks up the active group binding for a Feishu group chat ID.
     *
     * @param chatId - Feishu group `chat_id` to look up.
     * @returns The active `GroupBindingRecord`, or `undefined` if the group is not actively bound.
     */
    getGroupBinding(chatId: string): GroupBindingRecord | undefined {
        return this.querySql(
            `SELECT * FROM group_bindings WHERE chat_id = ? AND status = 'active' LIMIT 1`,
            parseGroupBindingRow,
            [chatId.trim()],
        )[0];
    }

    /**
     * Lists group bindings ordered by `updated_at` descending, optionally filtered by user email and unbound status.
     *
     * @param options - Optional filter specifying `email` and whether `includeUnbound` records should be returned (defaults to active only).
     * @returns An array of matching `GroupBindingRecord` entries.
     */
    listGroupBindings(options?: {
        email?: string | undefined;
        includeUnbound?: boolean | undefined;
    }): GroupBindingRecord[] {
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

    /**
     * Marks an active group binding as `unbound` and deletes all `group_members` rows for that chat inside a transaction.
     *
     * @param chatId - Feishu group `chat_id` to unbind.
     * @param now - Optional ISO timestamp for `updated_at`; defaults to the current time.
     * @returns `true` if an active binding was unbound; `false` if no active binding existed.
     */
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

    /**
     * Adds or updates a collaborator member in an actively bound Feishu group chat inside a transaction.
     * Fails with `unbound_group` if the chat has no active binding, or `already_owner` if `openId` is the group owner.
     *
     * @param input - Member details including `chatId`, `openId`, `addedByOpenId`, and optional `userId`, `displayName`, and `now` timestamp.
     * @returns A result object containing the upserted `GroupMemberRecord` on success, or a failure `reason`.
     */
    addGroupMember(input: {
        chatId: string;
        openId: string;
        userId?: string | undefined;
        displayName?: string | undefined;
        addedByOpenId: string;
        now?: string | undefined;
    }):
        | { ok: true; member: GroupMemberRecord }
        | { ok: false; reason: 'unbound_group' | 'already_owner' } {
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

    /**
     * Removes a collaborator member from an actively bound Feishu group chat inside a transaction.
     * Fails if the group is unbound, the target is the group owner, or the member does not exist.
     *
     * @param chatId - Feishu group `chat_id`.
     * @param openId - Feishu `open_id` of the collaborator to remove.
     * @returns `{ ok: true }` when removed, or `{ ok: false, reason }` describing why removal was rejected.
     */
    removeGroupMember(
        chatId: string,
        openId: string,
    ):
        | { ok: true }
        | { ok: false; reason: 'unbound_group' | 'cannot_remove_owner' | 'not_found' } {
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

    /**
     * Looks up a specific group member record by chat ID and Feishu `open_id`.
     *
     * @param chatId - Feishu group `chat_id`.
     * @param openId - Member's Feishu `open_id`.
     * @returns The matching `GroupMemberRecord`, or `undefined` if not found.
     */
    getGroupMember(chatId: string, openId: string): GroupMemberRecord | undefined {
        return this.queryOne('group_members', parseGroupMemberRow, {
            chat_id: chatId.trim(),
            open_id: openId.trim(),
        });
    }

    /**
     * Resolves a user's effective role (`owner` or `collaborator`) within an actively bound Feishu group chat.
     *
     * @param chatId - Feishu group `chat_id`.
     * @param openId - User's Feishu `open_id`.
     * @returns `'owner'` if the user owns the active binding, the stored member role if listed, or `undefined` if the group is unbound or the user is not a member.
     */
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

    /**
     * Lists all members of a Feishu group chat, ordered with `owner` first and then by `created_at` ascending.
     *
     * @param chatId - Feishu group `chat_id`.
     * @returns An array of `GroupMemberRecord` entries for the chat.
     */
    listGroupMembers(chatId: string): GroupMemberRecord[] {
        return this.querySql(
            `SELECT * FROM group_members WHERE chat_id = ?
             ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END ASC, created_at ASC`,
            parseGroupMemberRow,
            [chatId.trim()],
        );
    }

    /**
     * Inserts or updates an outbound message routing record in `outbound_messages` for reply and thread correlation.
     *
     * @param input - Outbound message metadata including `messageId`, `chatId`, `email`, `source`, and optional `rootId`, `threadId`, `clientId`, and `now` timestamp.
     * @returns The persisted `OutboundMessageRecord`.
     */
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

    /**
     * Looks up a recorded outbound message by its Feishu `message_id`.
     *
     * @param messageId - Feishu message ID to look up.
     * @returns The matching `OutboundMessageRecord`, or `undefined` if not found.
     */
    findOutboundMessage(messageId: string): OutboundMessageRecord | undefined {
        return this.queryOne('outbound_messages', parseOutboundMessageRow, {
            message_id: messageId.trim(),
        });
    }

    /**
     * Finds the most relevant outbound message record for an incoming reply by checking `parentId`, then `rootId`, then `threadId` in priority order.
     *
     * @param query - Reply correlation identifiers containing optional `parentId`, `rootId`, and `threadId`.
     * @returns The first matching `OutboundMessageRecord`, or `undefined` if none match.
     */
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
