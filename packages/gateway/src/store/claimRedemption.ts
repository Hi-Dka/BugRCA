import { type GatewayStore } from './GatewayStore';
import { type RedeemClaimResult } from './types';

/**
 * Represents the input parameters required to redeem a group claim token for a Feishu group chat.
 */
export interface RedeemClaimInput {
    token: string;
    chatId: string;
    openId: string;
    userId?: string | undefined;
    displayName?: string | undefined;
    nowMs?: number | undefined;
}

/**
 * Atomically validates and redeems a 2-use TTL claim token inside a SQLite transaction,
 * binding the group chat to the token's account and assigning the claimant as `owner`.
 */
export function executeClaimRedemption(
    store: GatewayStore,
    input: RedeemClaimInput,
): RedeemClaimResult {
    const tokenValue = input.token.trim();
    const chatId = input.chatId.trim();
    const openId = input.openId.trim();
    const userId = input.userId?.trim() || undefined;
    const displayName = input.displayName?.trim() || undefined;
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    return store.transaction(() => {
        const claimToken = store.getClaimToken(tokenValue);
        if (!claimToken) {
            return { ok: false, reason: 'not_found' };
        }

        const user = store.getUserByEmail(claimToken.email);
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

        const existingBinding = store.getGroupBinding(chatId);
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

        store.run(
            `UPDATE claim_tokens
             SET used_count = used_count + 1,
                 claimed_by_open_id = COALESCE(claimed_by_open_id, ?),
                 last_used_at = ?
             WHERE token = ?`,
            [openId, nowIso, tokenValue],
        );

        if (user.feishuOpenId === undefined && !store.getUserByOpenId(openId)) {
            store.bindUserFeishuOpenId(user.email, openId, userId, nowIso);
        }

        store.run(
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

        store.run(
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

        const updatedToken = store.getClaimToken(tokenValue)!;
        const binding = store.getGroupBinding(chatId)!;
        return {
            ok: true,
            binding,
            claimToken: updatedToken,
            remainingUses: Math.max(0, updatedToken.maxUses - updatedToken.usedCount),
        };
    });
}
