import { type WSConnectionStatus } from '@larksuiteoapi/node-sdk';
import {
    type CardActionEvent,
    type CardBuilder,
    type FeishuCardInput,
    type FeishuEmailLookupEntry,
    type MessageEvent,
    type ReceiverTarget,
    type SendMessageResult,
} from '@bugrca/shared';
import {
    type GatewayStore,
    type GatewayUserRecord,
    type GroupBindingRecord,
} from '../store';

/**
 * Snapshot of a single online local BugRCA client connection tracked by the gateway.
 */
export interface GatewayConnectionSnapshot {
    clientId: string;
    email: string;
    claimedChatIds: string[];
    connectedAt: string;
    lastHeartbeatAt: string;
}

/**
 * Aggregated runtime health and routing metrics reported by the gateway for `/gateway` status queries.
 */
export interface GatewayRuntimeStats {
    wsState: WSConnectionStatus | string;
    onlineConnections: number;
    uniqueOnlineUsers: number;
    onlineUserEmails: string[];
    activeGroupRoutes: number;
    rejectedCount: number;
    timeoutCount: number;
    connections: GatewayConnectionSnapshot[];
}

/**
 * Minimal Feishu messaging and directory adapter required by the gateway control plane.
 */
export interface GatewayFeishuAdapter {
    replyCard(messageId: string, card: FeishuCardInput): Promise<SendMessageResult>;
    sendCard(target: ReceiverTarget | undefined, card: FeishuCardInput): Promise<SendMessageResult>;
    patchCard(messageId: string, card: FeishuCardInput): Promise<void>;
    createCard(): CardBuilder;
    leaveGroup?: ((chatId: string) => Promise<void>) | undefined;
    lookupUserIdsByEmails?:
        | ((emails: readonly string[]) => Promise<FeishuEmailLookupEntry[]>)
        | undefined;
}

/**
 * Outcome of forwarding an authorized group message from the gateway to a bound local BugRCA client.
 */
export interface ForwardGroupMessageResult {
    delivered: boolean;
    reason?: 'offline' | 'user_disabled' | undefined;
}

/**
 * Configuration and dependency injection contract for constructing a `GatewayControl` instance.
 */
export interface GatewayControlConfig {
    feishu: GatewayFeishuAdapter;
    store: GatewayStore;
    adminEmails?: readonly string[] | undefined;
    adminOpenIds?: readonly string[] | undefined;
    adminUserIds?: readonly string[] | undefined;
    allowedEmailDomains?: readonly string[] | undefined;
    allowedTenantKey?: string | undefined;
    publicGatewayUrl: string;
    claimTtlMs: number;
    getBotOpenId: () => string | undefined;
    getRuntimeStats: () => GatewayRuntimeStats;
    onKickUser?: ((email: string, reason: string) => Promise<number> | number) | undefined;
    onUnbindGroup?: ((chatId: string) => void) | undefined;
    forwardGroupMessage: (
        binding: GroupBindingRecord,
        event: MessageEvent,
    ) => Promise<ForwardGroupMessageResult> | ForwardGroupMessageResult;
    forwardGroupCardAction: (
        binding: GroupBindingRecord,
        event: CardActionEvent,
    ) => Promise<Record<string, unknown> | undefined>;
}

export type DirectoryLookupResult =
    | { ok: true; openId: string }
    | { ok: false; reason: 'missing_lookup' | 'lookup_failed' | 'not_found'; detail?: string };

/**
 * Identity inputs evaluated when checking whether an actor holds super-admin privileges.
 */
export interface AdminIdentityCheck {
    openId?: string | undefined;
    userId?: string | undefined;
    user?: GatewayUserRecord | undefined;
}

/**
 * Shared internal context passed from `GatewayControl` to its specialized control-plane handlers.
 */
export interface GatewayControlContext {
    readonly config: GatewayControlConfig;
    readonly allowedEmailDomains: readonly string[];
    isSuperAdmin(ids: AdminIdentityCheck): boolean;
    replyCardAndRecord(messageId: string, chatId: string, card: CardBuilder): Promise<void>;
    lookupInternalOpenId(email: string): Promise<DirectoryLookupResult>;
}
