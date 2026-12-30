import {
    hasBotMention,
    type BotAddedEvent,
    type GroupRole,
    type MessageEvent,
} from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import {
    buildBoundGroupInfoCard,
    buildGroupClaimSuccessCard,
    buildGroupWelcomeCard,
    buildNoticeCard,
} from './cards';
import { parseGatewayGroupControlCommand } from './commandParser';
import { GroupMemberHandler } from './GroupMemberHandler';
import { type TenantGuard } from './TenantGuard';
import { type GatewayControlContext } from './types';

const log = logger.tag('GatewayControl');

/**
 * Handles group-chat gateway lifecycle (`bot.added`, `id`, `claim`, `member`) and
 * forwards authorized group traffic opaquely to the bound local BugRCA client.
 */
export class GroupControlHandler {
    private readonly memberHandler: GroupMemberHandler;

    /**
     * Creates a `GroupControlHandler` and initializes its companion `GroupMemberHandler`.
     *
     * @param ctx - Shared gateway control context.
     * @param tenantGuard - Enterprise tenant isolation guard.
     */
    constructor(
        private readonly ctx: GatewayControlContext,
        private readonly tenantGuard: TenantGuard,
    ) {
        this.memberHandler = new GroupMemberHandler(
            ctx,
            tenantGuard,
            (event, senderOpenId, senderUserId) =>
                this.replyUnboundGroupDeniedOrNotice(event, senderOpenId, senderUserId),
        );
    }

    /**
     * Handles the bot being added to a Feishu group by rejecting external, cross-tenant, or unauthorized operators via auto-leave, and posting a welcome card if the group is unbound.
     *
     * @param event - Incoming Feishu `BotAddedEvent`.
     */
    async handleBotAdded(event: BotAddedEvent): Promise<void> {
        const chatId = event.chatId.trim();
        const operatorOpenId = event.operator?.openId?.trim();
        const operatorUserId = event.operator?.userId?.trim();

        if (event.external === true) {
            await this.tenantGuard.attemptAutoLeave(
                chatId,
                `Rejected external Feishu group ${chatId} (external=true)`,
            );
            return;
        }

        if (
            !this.tenantGuard.isTenantKeyAllowed(event.tenantKey) ||
            !this.tenantGuard.isTenantKeyAllowed(event.operatorTenantKey)
        ) {
            await this.tenantGuard.attemptAutoLeave(
                chatId,
                `Rejected cross-tenant bot.added for group ${chatId} (tenantKey=${event.tenantKey ?? 'none'}, operatorTenantKey=${event.operatorTenantKey ?? 'none'})`,
            );
            return;
        }

        const operatorUser = operatorOpenId
            ? this.ctx.config.store.getUserByOpenId(operatorOpenId)
            : undefined;
        const isAdmin = this.ctx.isSuperAdmin({
            openId: operatorOpenId,
            userId: operatorUserId,
            user: operatorUser,
        });
        const authorized =
            isAdmin || (operatorUser !== undefined && operatorUser.status === 'enabled');

        if (!authorized) {
            await this.tenantGuard.attemptAutoLeave(
                chatId,
                `Unauthorized bot.added in group ${chatId} by operator openId=${operatorOpenId ?? 'none'} userId=${operatorUserId ?? 'none'}`,
            );
            return;
        }

        this.tenantGuard.latchTenantKeyIfTrusted(isAdmin, event.operatorTenantKey ?? event.tenantKey);

        if (!this.ctx.config.store.getGroupBinding(chatId)) {
            const card = buildGroupWelcomeCard(() => this.ctx.config.feishu.createCard(), chatId);
            try {
                await this.ctx.config.feishu.sendCard({ type: 'chat_id', id: chatId }, card);
            } catch (err) {
                log.debug(`Failed posting group welcome card to ${chatId}: ${String(err)}`);
            }
        }
    }

    /**
     * Processes bot-mentioned group messages and replies to gateway outbound threads, handling `id`/`claim`/`member` commands locally and forwarding authorized group messages to the bound client.
     * Ignores group messages that neither mention the bot nor reply to a tracked outbound message.
     *
     * @param event - Incoming group `MessageEvent`.
     */
    async handleGroupMessage(event: MessageEvent): Promise<void> {
        const botOpenId = this.ctx.config.getBotOpenId();
        const botMentioned = hasBotMention(event, botOpenId);
        const outboundReply = !botMentioned
            ? this.ctx.config.store.findOutboundMessageForReply({
                  parentId: event.parentId,
                  rootId: event.rootId,
                  threadId: event.threadId,
              })
            : undefined;

        if (!botMentioned && !outboundReply) {
            return;
        }

        if (
            !this.tenantGuard.isTenantKeyAllowed(event.tenantKey) ||
            !this.tenantGuard.isTenantKeyAllowed(event.sender?.tenantKey)
        ) {
            await this.replyNotice(
                event,
                '非本企业内部成员',
                'red',
                '仅限本企业内部成员与内部项目群使用 BugRCA，已拒绝来自外部租户的请求。',
            );
            return;
        }

        const senderOpenId = event.sender?.openId?.trim();
        const senderUserId = event.sender?.userId?.trim();
        const senderUser = senderOpenId
            ? this.ctx.config.store.getUserByOpenId(senderOpenId)
            : undefined;
        const isAdmin = this.ctx.isSuperAdmin({
            openId: senderOpenId,
            userId: senderUserId,
            user: senderUser,
        });
        this.tenantGuard.latchTenantKeyIfTrusted(isAdmin, event.sender?.tenantKey ?? event.tenantKey);

        const parsed = botMentioned
            ? parseGatewayGroupControlCommand(event, botOpenId)
            : undefined;

        if (parsed?.kind === 'chat_id') {
            await this.handleGroupIdCommand(event, senderOpenId, senderUserId);
            return;
        }
        if (parsed?.kind === 'claim') {
            await this.handleGroupClaimCommand(event, parsed.token, senderOpenId, senderUserId);
            return;
        }
        if (
            parsed?.kind === 'invalid' &&
            (parsed.reason === 'missing_claim_token' || parsed.reason === 'invalid_claim_command')
        ) {
            await this.replyNotice(
                event,
                'Claim 命令格式提示',
                'orange',
                '请使用格式：@机器人 claim 口令（需在 2 次使用限制及有效期内完成绑定）',
            );
            return;
        }
        if (parsed?.kind === 'member') {
            await this.memberHandler.handleCommand(event, parsed, senderOpenId);
            return;
        }
        if (
            parsed?.kind === 'invalid' &&
            (parsed.reason === 'invalid_member_command' || parsed.reason === 'missing_member_target')
        ) {
            await this.memberHandler.handleInvalidSyntax(event, senderOpenId, senderUserId);
            return;
        }

        const binding = this.ctx.config.store.getGroupBinding(event.chatId);
        if (!binding) {
            await this.replyUnboundGroupDeniedOrNotice(event, senderOpenId, senderUserId);
            return;
        }

        const ownerAccount = this.ctx.config.store.getUserByEmail(binding.email);
        if (!ownerAccount || ownerAccount.status !== 'enabled') {
            await this.replyNotice(
                event,
                '关联网关账号不可用',
                'red',
                `群绑定的账号 ${binding.email} 已被禁用或不存在，请联系超级管理员。`,
            );
            return;
        }

        const role: GroupRole | undefined = senderOpenId
            ? this.ctx.config.store.getGroupMemberRole(event.chatId, senderOpenId)
            : undefined;
        if (!role) {
            await this.replyNotice(
                event,
                '无操作权限',
                'orange',
                '你尚未被添加为本群 BugRCA 授权成员。请联系群项目管理员发送 @机器人 member add @你 进行授权。',
            );
            return;
        }

        const enriched: MessageEvent = { ...event, senderRole: role };
        if (botOpenId !== undefined) enriched.botOpenId = botOpenId;

        const forwarded = await this.ctx.config.forwardGroupMessage(binding, enriched);
        if (!forwarded.delivered) {
            await this.replyNotice(event, '本地 BugRCA 客户端当前离线', 'orange', [
                `当前群（${binding.chatId}）对应的本地 BugRCA 客户端尚未连接到网关（绑定账号：${binding.email}）。`,
                '请群项目管理员启动或重连本地程序后重试。',
            ]);
        }
    }

    /**
     * Replies to a message in an unbound group with either an access-denied notice or binding instructions depending on whether the sender is an enabled user or super-admin.
     *
     * @param event - Incoming group message event.
     * @param senderOpenId - Optional trimmed Feishu OpenID of the sender.
     * @param senderUserId - Optional trimmed Feishu user ID of the sender.
     */
    private async replyUnboundGroupDeniedOrNotice(
        event: MessageEvent,
        senderOpenId: string | undefined,
        senderUserId: string | undefined,
    ): Promise<void> {
        const senderUser = senderOpenId
            ? this.ctx.config.store.getUserByOpenId(senderOpenId)
            : undefined;
        const canBootstrap =
            this.ctx.isSuperAdmin({ openId: senderOpenId, userId: senderUserId, user: senderUser }) ||
            (senderUser !== undefined && senderUser.status === 'enabled');
        if (!canBootstrap) {
            await this.replyNotice(
                event,
                '当前群未绑定且无操作权限',
                'orange',
                '当前仅限管理员开通权限的企业内部员工使用，请联系超级管理员开通账号并获取 Claim 口令。',
            );
            return;
        }
        await this.replyNotice(event, '当前群尚未绑定 BugRCA 实例', 'blue', [
            `当前群 Chat ID：${event.chatId}`,
            '请发送 @机器人 claim 口令 完成群绑定（可使用 @机器人 id 随时查看群 Chat ID）。',
        ]);
    }

    /**
     * Handles `@bot id` by returning bound group configuration to authorized members, or the unbound group Chat ID to users permitted to bootstrap bindings.
     *
     * @param event - Incoming `@bot id` group message event.
     * @param senderOpenId - Optional trimmed Feishu OpenID of the sender.
     * @param senderUserId - Optional trimmed Feishu user ID of the sender.
     */
    private async handleGroupIdCommand(
        event: MessageEvent,
        senderOpenId: string | undefined,
        senderUserId: string | undefined,
    ): Promise<void> {
        const binding = this.ctx.config.store.getGroupBinding(event.chatId);
        if (binding) {
            const role = senderOpenId
                ? this.ctx.config.store.getGroupMemberRole(event.chatId, senderOpenId)
                : undefined;
            if (!role) {
                await this.replyNotice(
                    event,
                    '无操作权限',
                    'orange',
                    '你不是该已绑定项目群的授权成员，无法查看群配置信息。',
                );
                return;
            }
            await this.ctx.replyCardAndRecord(
                event.messageId,
                event.chatId,
                buildBoundGroupInfoCard(() => this.ctx.config.feishu.createCard(), binding, role),
            );
            return;
        }

        const senderUser = senderOpenId
            ? this.ctx.config.store.getUserByOpenId(senderOpenId)
            : undefined;
        const canBootstrap =
            this.ctx.isSuperAdmin({ openId: senderOpenId, userId: senderUserId, user: senderUser }) ||
            (senderUser !== undefined && senderUser.status === 'enabled');
        if (!canBootstrap) {
            await this.replyUnboundGroupDeniedOrNotice(event, senderOpenId, senderUserId);
            return;
        }

        await this.replyNotice(event, '当前群 Chat ID', 'blue', [
            `- Chat ID：${event.chatId}`,
            '- 绑定状态：尚未绑定',
            '- 请发送 @机器人 claim 口令 完成群绑定，并将上述 Chat ID 填入本地 bugrca.config.ts 的 feishu.defaultChatId。',
        ]);
    }

    /**
     * Redeems a claim token to bind the current group to the token's gateway account, making the redeeming sender the group Project Admin (`owner`).
     *
     * @param event - Incoming `@bot claim` group message event.
     * @param token - Claim token string extracted from the command.
     * @param senderOpenId - Optional trimmed Feishu OpenID of the redeeming sender.
     * @param senderUserId - Optional trimmed Feishu user ID of the redeeming sender.
     */
    private async handleGroupClaimCommand(
        event: MessageEvent,
        token: string,
        senderOpenId: string | undefined,
        senderUserId: string | undefined,
    ): Promise<void> {
        if (!senderOpenId) {
            await this.replyNotice(
                event,
                '绑定失败',
                'red',
                '未识别到你的飞书 OpenID，无法执行 Claim 绑定。',
            );
            return;
        }

        const redeemed = this.ctx.config.store.redeemClaimToken({
            token,
            chatId: event.chatId,
            openId: senderOpenId,
            ...(senderUserId !== undefined && { userId: senderUserId }),
        });

        if (!redeemed.ok) {
            const msgMap: Record<typeof redeemed.reason, string> = {
                not_found: 'Claim 口令无效，请核对后重试或联系超级管理员重新生成。',
                expired: 'Claim 口令已过期，请联系超级管理员执行 /user claim 重新签发。',
                exhausted: '该 Claim 口令已达到最大使用次数上限（2 次），请联系超级管理员重新签发。',
                open_id_mismatch: '该 Claim 口令已与其他飞书账号绑定，无法由当前账号兑换。',
                user_disabled: '该口令对应的网关账号已被禁用，请联系超级管理员。',
                group_already_bound: `当前群已由其他账号（${redeemed.existingEmail ?? '其他用户'}）绑定。如需更换，请联系超级管理员执行 /user unbind ${event.chatId}。`,
            };
            await this.replyNotice(event, '群绑定失败', 'orange', msgMap[redeemed.reason]);
            return;
        }

        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildGroupClaimSuccessCard(
                () => this.ctx.config.feishu.createCard(),
                redeemed.binding,
                redeemed.remainingUses,
            ),
        );
    }

    /**
     * Replies to a group message with a formatted notice card and records the outbound message in the gateway store.
     *
     * @param event - Message event to reply to.
     * @param title - Card header title.
     * @param color - Card header color theme.
     * @param markdown - Markdown body string or array of lines joined with newlines.
     */
    private async replyNotice(
        event: MessageEvent,
        title: string,
        color: 'blue' | 'green' | 'orange' | 'red',
        markdown: string | readonly string[],
    ): Promise<void> {
        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildNoticeCard(() => this.ctx.config.feishu.createCard(), title, color, markdown),
        );
    }
}
