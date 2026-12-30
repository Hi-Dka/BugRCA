import { type GroupRole } from '@bugrca/shared';

export const USER_ROLES = ['user', 'admin'] as const;
export const USER_STATUSES = ['enabled', 'disabled'] as const;
export const BINDING_STATUSES = ['active', 'unbound'] as const;
export const GROUP_ROLES = ['owner', 'collaborator'] as const;
export const OUTBOUND_SOURCES = ['gateway', 'client'] as const;

export type GatewayUserRole = (typeof USER_ROLES)[number];
export type GatewayUserStatus = (typeof USER_STATUSES)[number];
export type GroupBindingStatus = (typeof BINDING_STATUSES)[number];
export type OutboundMessageSource = (typeof OUTBOUND_SOURCES)[number];

/**
 * Represents a persisted gateway user account record from the `gateway_users` table.
 */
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

/**
 * Represents a persisted group claim token record from the `claim_tokens` table, tracking usage limits and expiration.
 */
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

/**
 * Represents a persisted binding between a Feishu group chat and a gateway user account from the `group_bindings` table.
 */
export interface GroupBindingRecord {
    chatId: string;
    email: string;
    ownerOpenId: string;
    ownerUserId?: string;
    status: GroupBindingStatus;
    createdAt: string;
    updatedAt: string;
}

/**
 * Represents a persisted member entry and role within a bound Feishu group chat from the `group_members` table.
 */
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

/**
 * Represents a persisted outbound message routing record from the `outbound_messages` table used to correlate replies and threads.
 */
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
