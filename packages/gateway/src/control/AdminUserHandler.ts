import { type MessageEvent } from '@bugrca/shared';
import { formatLocalTimestamp, logger } from '@bugrca/shared';
import { isEmailDomainAllowed, isValidCorporateEmail } from '../config';
import { generateRandomPassword, normalizeGatewayEmail } from '../store';
import {
    buildAdminUserHelpCard,
    buildDirectClaimCard,
    buildInternalOnboardingDmCard,
    buildNoticeCard,
} from './cards';
import { type GatewayControlContext } from './types';

const log = logger.tag('GatewayControl');

/**
 * Handles super-admin `/user` private-chat lifecycle commands (`add`, `claim`, `list`,
 * `reset`, `disable`, `enable`, `kick`, `unbind`).
 */
export class AdminUserHandler {
    /**
     * Creates an `AdminUserHandler` bound to the shared gateway control context.
     *
     * @param ctx - Shared gateway control context providing store access, Feishu adapter, and directory lookups.
     */
    constructor(private readonly ctx: GatewayControlContext) {}

    /**
     * Dispatches a super-admin `/user` private-chat command to the matching subcommand handler, or replies with help for unknown subcommands.
     *
     * @param event - Incoming private-chat message event from the super-admin.
     * @param rawText - Trimmed raw text of the `/user` command.
     * @param adminActor - Identifier of the super-admin issuing the command, recorded on created claim tokens.
     */
    async handleUserCommand(
        event: MessageEvent,
        rawText: string,
        adminActor: string,
    ): Promise<void> {
        const tokens = rawText.trim().split(/\s+/);
        const sub = tokens[1]?.toLowerCase();

        switch (sub) {
            case 'add':
                await this.handleAdd(event, tokens, adminActor);
                return;
            case 'claim':
                await this.handleClaim(event, tokens, adminActor);
                return;
            case 'list':
                await this.handleList(event);
                return;
            case 'reset':
                await this.handleReset(event, tokens);
                return;
            case 'disable':
            case 'enable':
                await this.handleToggleStatus(event, sub, tokens[2]);
                return;
            case 'kick':
                await this.handleKick(event, tokens[2]);
                return;
            case 'unbind':
                await this.handleUnbind(event, tokens[2]);
                return;
            default:
                await this.replyHelp(event);
        }
    }

    /**
     * Validates a corporate email, resolves its internal Feishu OpenID, creates the gateway user and initial 2-use claim token, and sends an onboarding DM.
     * Replies with an error or notice card if the email domain is disallowed, the account or OpenID already exists, or the directory lookup fails.
     *
     * @param event - Incoming `/user add` message event.
     * @param tokens - Whitespace-split command tokens (`['/user', 'add', email, optionalPassword]`).
     * @param adminActor - Identifier of the super-admin creating the user and claim token.
     */
    private async handleAdd(
        event: MessageEvent,
        tokens: readonly string[],
        adminActor: string,
    ): Promise<void> {
        const rawEmail = tokens[2];
        const explicitPassword = tokens[3];
        if (!rawEmail || !isValidCorporateEmail(rawEmail) || tokens.length > 4) {
            await this.replyHelp(event, '用法：/user add 企业邮箱 [可选初始密码]');
            return;
        }
        const email = normalizeGatewayEmail(rawEmail);
        if (!isEmailDomainAllowed(email, this.ctx.allowedEmailDomains)) {
            await this.replyNotice(
                event,
                '邮箱域名不在企业允许范围内',
                'red',
                `仅允许添加企业域名邮箱（${this.ctx.allowedEmailDomains.join(', ')}），已拒绝 ${email}。`,
            );
            return;
        }
        if (this.ctx.config.store.getUserByEmail(email)) {
            await this.replyNotice(event, '创建用户失败', 'orange', `账号 ${email} 已存在。`);
            return;
        }

        const lookup = await this.ctx.lookupInternalOpenId(email);
        if (!lookup.ok) {
            const detailMsg =
                lookup.reason === 'lookup_failed'
                    ? `查询企业通讯录失败（${lookup.detail ?? '未知错误'}），未创建账号。`
                    : '未能在企业飞书通讯录中找到该邮箱对应的内部员工 OpenID（请确认邮箱拼写、机器人 contact:user.id:readonly 权限及应用可用范围），未创建账号。';
            await this.replyNotice(event, '企业员工身份校验未通过', 'red', detailMsg);
            return;
        }

        if (this.ctx.config.store.getUserByOpenId(lookup.openId)) {
            await this.replyNotice(
                event,
                '创建用户失败',
                'orange',
                `飞书员工 ${lookup.openId} 已绑定其他网关账号。`,
            );
            return;
        }

        const initialPassword = explicitPassword ?? generateRandomPassword();
        const user = this.ctx.config.store.createUser({
            email,
            password: initialPassword,
            feishuOpenId: lookup.openId,
        });
        const claim = this.ctx.config.store.createClaimToken({
            email: user.email,
            ttlMs: this.ctx.config.claimTtlMs,
            maxUses: 2,
            createdBy: adminActor,
        });
        const dmSent = await this.sendOnboardingDm({
            openId: lookup.openId,
            email: user.email,
            initialPassword,
            claimToken: claim.token,
            expiresAt: claim.expiresAt,
        });

        await this.replyNotice(event, '已开通内部员工账号', 'green', [
            `- 邮箱：${user.email}`,
            `- 员工 OpenID：${lookup.openId}`,
            `- 初始 Claim 口令（最多 2 次）：${claim.token}`,
            `- 口令过期时间：${formatLocalTimestamp(claim.expiresAt)}`,
            dmSent
                ? '- 已主动私聊将登录配置与 Claim 口令发送给该同事（无需提前私聊机器人）。'
                : '- 账号已创建，但主动私聊投递失败，请确认同事在应用可用范围内后转交配置。',
        ]);
    }

    /**
     * Issues a new 2-use claim token for an existing enabled user and attempts to deliver it via direct message.
     * Lazily binds the user's Feishu OpenID via directory lookup if not yet bound and not claimed by another account.
     *
     * @param event - Incoming `/user claim` message event.
     * @param tokens - Whitespace-split command tokens (`['/user', 'claim', email, optionalMinutes]`).
     * @param adminActor - Identifier of the super-admin issuing the claim token.
     */
    private async handleClaim(
        event: MessageEvent,
        tokens: readonly string[],
        adminActor: string,
    ): Promise<void> {
        const rawEmail = tokens[2];
        const rawMinutes = tokens[3];
        if (!rawEmail || !isValidCorporateEmail(rawEmail)) {
            await this.replyHelp(event, '用法：/user claim 邮箱 [有效分钟数]');
            return;
        }
        const email = normalizeGatewayEmail(rawEmail);
        let user = this.ctx.config.store.getUserByEmail(email);
        if (!user) {
            await this.replyNotice(event, '未找到用户', 'orange', `账号 ${email} 不存在。`);
            return;
        }
        if (user.status !== 'enabled') {
            await this.replyNotice(
                event,
                '账号已禁用',
                'orange',
                `账号 ${user.email} 当前处于禁用状态，请先执行 /user enable。`,
            );
            return;
        }

        let ttlMs = this.ctx.config.claimTtlMs;
        if (rawMinutes !== undefined) {
            const mins = Number(rawMinutes);
            if (!Number.isFinite(mins) || mins <= 0) {
                await this.replyHelp(event, '有效分钟数必须为正数。');
                return;
            }
            ttlMs = Math.round(mins * 60_000);
        }

        if (!user.feishuOpenId) {
            const lookup = await this.ctx.lookupInternalOpenId(user.email);
            if (lookup.ok && !this.ctx.config.store.getUserByOpenId(lookup.openId)) {
                user = this.ctx.config.store.bindUserFeishuOpenId(user.email, lookup.openId) ?? user;
            }
        }

        const claim = this.ctx.config.store.createClaimToken({
            email: user.email,
            ttlMs,
            maxUses: 2,
            createdBy: adminActor,
        });
        const dmTargetOpenId = user.feishuOpenId;
        const dmSent = dmTargetOpenId
            ? await this.sendDirectClaimDm(dmTargetOpenId, user.email, claim.token, claim.expiresAt)
            : false;

        await this.replyNotice(event, '已签发 Claim 口令', 'green', [
            `- 邮箱：${user.email}`,
            `- 绑定飞书 OpenID：${user.feishuOpenId ?? '未绑定'}`,
            `- Claim 口令（最多 2 次）：${claim.token}`,
            `- 过期时间：${formatLocalTimestamp(claim.expiresAt)}`,
            dmSent
                ? `- 已通过私聊主动推送给 ${dmTargetOpenId}`
                : '- 未能主动推送私聊，请将该口令发送给用户。',
        ]);
    }

    /**
     * Lists all provisioned gateway users along with their role, status, bound Feishu OpenID, and bound group count.
     *
     * @param event - Incoming `/user list` message event.
     */
    private async handleList(event: MessageEvent): Promise<void> {
        const users = this.ctx.config.store.listUsers();
        const bindings = this.ctx.config.store.listGroupBindings();
        const counts = new Map<string, number>();
        for (const b of bindings) {
            counts.set(b.email, (counts.get(b.email) ?? 0) + 1);
        }
        const lines =
            users.length > 0
                ? users.map(
                      (u) =>
                          `- ${u.email} [${u.role}/${u.status}] OpenID=${u.feishuOpenId ?? '未绑定'} 已绑群=${counts.get(u.email) ?? 0}`,
                  )
                : ['- 暂无已开通用户'];
        await this.replyNotice(event, `网关用户列表（共 ${users.length} 人）`, 'blue', lines);
    }

    /**
     * Resets the gateway login password for the specified user email and replies with the outcome.
     *
     * @param event - Incoming `/user reset` message event.
     * @param tokens - Whitespace-split command tokens (`['/user', 'reset', email, newPassword]`).
     */
    private async handleReset(event: MessageEvent, tokens: readonly string[]): Promise<void> {
        const email = tokens[2];
        const newPw = tokens[3];
        if (!email || !newPw) {
            await this.replyHelp(event, '用法：/user reset 邮箱 新密码');
            return;
        }
        const updated = this.ctx.config.store.updateUserPassword(email, newPw);
        await this.replyNotice(
            event,
            updated ? '已重置密码' : '未找到用户',
            updated ? 'green' : 'orange',
            updated ? `账号 ${updated.email} 密码已重置。` : `账号 ${email} 不存在。`,
        );
    }

    /**
     * Enables or disables a gateway user account and kicks active client connections when disabling.
     *
     * @param event - Incoming `/user disable` or `/user enable` message event.
     * @param sub - Subcommand specifying whether to `'disable'` or `'enable'` the account.
     * @param email - Optional target user email extracted from the command tokens.
     */
    private async handleToggleStatus(
        event: MessageEvent,
        sub: 'disable' | 'enable',
        email: string | undefined,
    ): Promise<void> {
        if (!email) {
            await this.replyHelp(event, `用法：/user ${sub} 邮箱`);
            return;
        }
        const status = sub === 'disable' ? 'disabled' : 'enabled';
        const updated = this.ctx.config.store.setUserStatus(email, status);
        let kicked = 0;
        if (updated && status === 'disabled' && this.ctx.config.onKickUser) {
            kicked = await this.ctx.config.onKickUser(
                updated.email,
                'Account disabled by administrator',
            );
        }
        await this.replyNotice(
            event,
            updated ? (status === 'disabled' ? '已禁用账号' : '已启用账号') : '未找到用户',
            updated ? 'green' : 'orange',
            updated
                ? `账号 ${updated.email} 状态已设为 ${status}${kicked > 0 ? `（已踢出 ${kicked} 个在线连接）` : ''}。`
                : `账号 ${email} 不存在。`,
        );
    }

    /**
     * Disconnects all active gateway client connections for the specified user email via `onKickUser`.
     *
     * @param event - Incoming `/user kick` message event.
     * @param email - Optional target user email extracted from the command tokens.
     */
    private async handleKick(event: MessageEvent, email: string | undefined): Promise<void> {
        if (!email) {
            await this.replyHelp(event, '用法：/user kick 邮箱');
            return;
        }
        const kicked = this.ctx.config.onKickUser
            ? await this.ctx.config.onKickUser(email, 'Kicked by administrator')
            : 0;
        await this.replyNotice(
            event,
            '已执行客户端下线',
            'blue',
            `账号 ${email} 共断开 ${kicked} 个在线连接。`,
        );
    }

    /**
     * Unbinds the specified project group from the gateway store, invokes `onUnbindGroup` if unbound, and replies with the result.
     *
     * @param event - Incoming `/user unbind` message event.
     * @param targetChatId - Optional Feishu group `chatId` to unbind.
     */
    private async handleUnbind(event: MessageEvent, targetChatId: string | undefined): Promise<void> {
        if (!targetChatId) {
            await this.replyHelp(event, '用法：/user unbind 群ChatID');
            return;
        }
        const unbound = this.ctx.config.store.unbindGroup(targetChatId);
        if (unbound) {
            this.ctx.config.onUnbindGroup?.(targetChatId);
        }
        await this.replyNotice(
            event,
            unbound ? '已解绑项目群' : '未找到活跃群绑定',
            unbound ? 'green' : 'orange',
            unbound
                ? `群 ${targetChatId} 已解绑并清理协作者列表，后续可重新使用 Claim 绑定。`
                : `群 ${targetChatId} 当前无有效绑定。`,
        );
    }

    /**
     * Sends an onboarding direct-message card with gateway credentials and initial claim token to a newly provisioned employee.
     * Logs a warning and returns `false` if card delivery fails instead of throwing.
     *
     * @param input - Onboarding payload containing target `openId`, `email`, `initialPassword`, `claimToken`, and `expiresAt`.
     * @returns `true` if the onboarding card was delivered; `false` on delivery error.
     */
    private async sendOnboardingDm(input: {
        openId: string;
        email: string;
        initialPassword: string;
        claimToken: string;
        expiresAt: string;
    }): Promise<boolean> {
        try {
            await this.ctx.config.feishu.sendCard(
                { type: 'open_id', id: input.openId },
                buildInternalOnboardingDmCard(() => this.ctx.config.feishu.createCard(), {
                    ...input,
                    publicGatewayUrl: this.ctx.config.publicGatewayUrl,
                }),
            );
            return true;
        } catch (err) {
            log.warn(`Failed sending onboarding DM to ${input.openId}: ${String(err)}`);
            return false;
        }
    }

    /**
     * Sends a newly issued group-binding claim token card directly to the user's Feishu OpenID.
     * Logs a warning and returns `false` if card delivery fails instead of throwing.
     *
     * @param openId - Recipient employee's Feishu OpenID.
     * @param email - Gateway account email associated with the claim token.
     * @param claimToken - Claim token string to deliver.
     * @param expiresAt - ISO timestamp string indicating when the claim token expires.
     * @returns `true` if the claim card was delivered; `false` on delivery error.
     */
    private async sendDirectClaimDm(
        openId: string,
        email: string,
        claimToken: string,
        expiresAt: string,
    ): Promise<boolean> {
        try {
            await this.ctx.config.feishu.sendCard(
                { type: 'open_id', id: openId },
                buildDirectClaimCard(() => this.ctx.config.feishu.createCard(), {
                    openId,
                    email,
                    claimToken,
                    expiresAt,
                }),
            );
            return true;
        } catch (err) {
            log.warn(`Failed sending direct claim DM to ${openId}: ${String(err)}`);
            return false;
        }
    }

    /**
     * Replies to the admin message with the super-admin `/user` command reference card.
     *
     * @param event - Message event to reply to.
     * @param notice - Optional warning or usage notice prepended to the help card.
     */
    private async replyHelp(event: MessageEvent, notice?: string): Promise<void> {
        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildAdminUserHelpCard(() => this.ctx.config.feishu.createCard(), notice),
        );
    }

    /**
     * Replies to the admin message with a formatted notice card and records the outbound message in the gateway store.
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
