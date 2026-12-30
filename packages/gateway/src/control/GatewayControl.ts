import {
    type BotAddedEvent,
    type CardActionEvent,
    type CardBuilder,
    type MessageEvent,
} from '@bugrca/shared';
import { normalizeGatewayEmail } from '../store';
import { AdminUserHandler } from './AdminUserHandler';
import { GroupControlHandler } from './GroupControlHandler';
import { SelfServiceHandler } from './SelfServiceHandler';
import { TenantGuard } from './TenantGuard';
import {
    type AdminIdentityCheck,
    type DirectoryLookupResult,
    type GatewayControlConfig,
    type GatewayControlContext,
} from './types';

/**
 * Coordinates Feishu Proxy Gateway control-plane interactions across enterprise tenant
 * isolation, `p2p` super-admin provisioning / self-service, group `id`/`claim`/`member`
 * management, and opaque forwarding of authorized group messages and card callbacks.
 */
export class GatewayControl {
    private readonly adminOpenIds: Set<string>;
    private readonly adminUserIds: Set<string>;
    private readonly adminEmails: Set<string>;
    private readonly tenantGuard: TenantGuard;
    private readonly selfServiceHandler: SelfServiceHandler;
    private readonly groupHandler: GroupControlHandler;

    /**
     * Creates a `GatewayControl` coordinator, normalizing configured admin identifiers and wiring up the tenant guard and message/group handlers.
     *
     * @param config - Gateway control-plane configuration including Feishu adapter, store, admin lists, tenant settings, and forwarding callbacks.
     */
    constructor(private readonly config: GatewayControlConfig) {
        this.adminOpenIds = new Set(
            (config.adminOpenIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        );
        this.adminUserIds = new Set(
            (config.adminUserIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        );
        this.adminEmails = new Set(
            (config.adminEmails ?? [])
                .map((email) => normalizeGatewayEmail(email))
                .filter((email) => email.length > 0),
        );

        this.tenantGuard = new TenantGuard(config.feishu, config.allowedTenantKey);

        const ctx: GatewayControlContext = {
            config,
            allowedEmailDomains: config.allowedEmailDomains ?? [],
            isSuperAdmin: (ids) => this.isSuperAdmin(ids),
            replyCardAndRecord: (messageId, chatId, card) =>
                this.replyCardAndRecord(messageId, chatId, card),
            lookupInternalOpenId: (email) => this.lookupInternalOpenId(email),
        };

        const adminUserHandler = new AdminUserHandler(ctx);
        this.selfServiceHandler = new SelfServiceHandler(ctx, this.tenantGuard, adminUserHandler);
        this.groupHandler = new GroupControlHandler(ctx, this.tenantGuard);
    }

    /**
     * Adds a dynamically resolved super-admin Feishu OpenID to the in-memory admin set if non-empty.
     *
     * @param openId - Feishu OpenID to register as a super-admin.
     */
    addResolvedAdminOpenId(openId: string): void {
        const trimmed = openId.trim();
        if (trimmed) {
            this.adminOpenIds.add(trimmed);
        }
    }

    /**
     * Returns the currently enforced or lazily pinned enterprise tenant key, if any.
     *
     * @returns The expected Feishu tenant key, or `undefined` if not yet configured or pinned.
     */
    getExpectedTenantKey(): string | undefined {
        return this.tenantGuard.getExpectedTenantKey();
    }

    /**
     * Returns a snapshot array of all super-admin Feishu OpenIDs currently known to this controller.
     *
     * @returns Array of resolved super-admin OpenIDs.
     */
    getResolvedAdminOpenIds(): string[] {
        return Array.from(this.adminOpenIds);
    }

    /**
     * Delegates a bot-added-to-group event to `GroupControlHandler` for tenancy verification, authorization, and welcome card posting.
     *
     * @param event - Incoming Feishu `BotAddedEvent`.
     */
    async handleBotAdded(event: BotAddedEvent): Promise<void> {
        await this.groupHandler.handleBotAdded(event);
    }

    /**
     * Routes an incoming Feishu message event to `SelfServiceHandler` for private chats (`p2p`) or `GroupControlHandler` for group chats (`group`).
     *
     * @param event - Incoming Feishu `MessageEvent`.
     */
    async handleMessage(event: MessageEvent): Promise<void> {
        if (event.chatType === 'p2p') {
            await this.selfServiceHandler.handleP2pMessage(event);
            return;
        }
        if (event.chatType === 'group') {
            await this.groupHandler.handleGroupMessage(event);
        }
    }

    /**
     * Verifies tenancy, group binding, and group membership, attaches `senderRole`, and
     * forwards the interactive card callback opaquely to the bound BugRCA client.
     */
    async handleCardAction(event: CardActionEvent): Promise<Record<string, unknown> | undefined> {
        if (!event.actionValue) {
            return undefined;
        }

        if (!this.tenantGuard.isTenantKeyAllowed(event.tenantKey)) {
            return {
                toast: {
                    type: 'warning',
                    content: '非本企业内部成员，无权操作此卡片',
                },
            };
        }

        const chatId = event.chatId?.trim();
        if (!chatId) {
            return {
                toast: {
                    type: 'warning',
                    content: '仅群聊内的卡片支持交互操作',
                },
            };
        }

        const binding = this.config.store.getGroupBinding(chatId);
        if (!binding) {
            return {
                toast: {
                    type: 'warning',
                    content: '当前群尚未绑定 BugRCA 实例或已解绑',
                },
            };
        }

        const openId = event.openId?.trim();
        const role = openId ? this.config.store.getGroupMemberRole(chatId, openId) : undefined;
        if (!role) {
            return {
                toast: {
                    type: 'warning',
                    content: '无权限：你不是该群已授权的 BugRCA 成员',
                },
            };
        }

        const botOpenId = this.config.getBotOpenId();
        const enriched: CardActionEvent = { ...event, senderRole: role };
        if (botOpenId !== undefined) enriched.botOpenId = botOpenId;

        return this.config.forwardGroupCardAction(binding, enriched);
    }

    /**
     * Checks whether the given identity belongs to a super-admin by OpenID, user ID, stored admin role, or normalized admin email.
     *
     * @param ids - Candidate identity fields (`openId`, `userId`, and/or `user` record) to check.
     * @returns `true` if any super-admin criterion matches; otherwise `false`.
     */
    private isSuperAdmin(ids: AdminIdentityCheck): boolean {
        if (ids.openId && this.adminOpenIds.has(ids.openId)) {
            return true;
        }
        if (ids.userId && this.adminUserIds.has(ids.userId)) {
            return true;
        }
        if (ids.user) {
            if (ids.user.role === 'admin') {
                return true;
            }
            if (this.adminEmails.has(normalizeGatewayEmail(ids.user.email))) {
                return true;
            }
        }
        return false;
    }

    /**
     * Replies to a Feishu message with a card and records the resulting outbound message ID in the gateway store for reply-thread tracking.
     *
     * @param messageId - Target Feishu message ID to reply to.
     * @param chatId - Fallback chat ID used if the Feishu response omits `chatId`.
     * @param card - Card builder to send as the reply.
     */
    private async replyCardAndRecord(
        messageId: string,
        chatId: string,
        card: CardBuilder,
    ): Promise<void> {
        const sent = await this.config.feishu.replyCard(messageId, card);
        if (sent.messageId) {
            this.config.store.recordOutboundMessage({
                messageId: sent.messageId,
                chatId: sent.chatId ?? chatId,
                rootId: sent.rootId,
                threadId: sent.threadId,
                email: 'gateway@system',
                source: 'gateway',
            });
        }
    }

    /**
     * Looks up an internal employee's Feishu OpenID by corporate email via the configured Feishu adapter.
     * Never throws; returns a structured failure reason when the lookup capability is unavailable, the email is not found, or the API call fails.
     *
     * @param email - Normalized corporate email address to look up.
     * @returns A `DirectoryLookupResult` containing the resolved `openId` or a failure reason.
     */
    private async lookupInternalOpenId(email: string): Promise<DirectoryLookupResult> {
        if (!this.config.feishu.lookupUserIdsByEmails) {
            return { ok: false, reason: 'missing_lookup' };
        }
        try {
            const entries = await this.config.feishu.lookupUserIdsByEmails([email]);
            const openId = entries[0]?.openId?.trim();
            if (!openId) {
                return { ok: false, reason: 'not_found' };
            }
            return { ok: true, openId };
        } catch (err) {
            return {
                ok: false,
                reason: 'lookup_failed',
                detail: err instanceof Error ? err.message : String(err),
            };
        }
    }
}
