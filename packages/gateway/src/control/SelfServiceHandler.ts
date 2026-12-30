import { type MessageEvent } from '@bugrca/shared';
import { type GatewayUserRecord } from '../store';
import { type AdminUserHandler } from './AdminUserHandler';
import {
    buildGatewayStatusCard,
    buildNoticeCard,
    buildRegisteredP2pGuideCard,
} from './cards';
import { type TenantGuard } from './TenantGuard';
import { type GatewayControlContext } from './types';

/**
 * Handles private-chat (`p2p`) closed access boundary, `/password` self-service,
 * `/gateway` (`/gw`) ops status, and dispatching `/user` to `AdminUserHandler`.
 */
export class SelfServiceHandler {
    /**
     * Creates a `SelfServiceHandler` for private-chat access control, self-service commands, and admin command routing.
     *
     * @param ctx - Shared gateway control context.
     * @param tenantGuard - Enterprise tenant isolation guard.
     * @param adminUserHandler - Handler responsible for `/user` super-admin subcommands.
     */
    constructor(
        private readonly ctx: GatewayControlContext,
        private readonly tenantGuard: TenantGuard,
        private readonly adminUserHandler: AdminUserHandler,
    ) {}

    /**
     * Handles an incoming private-chat (`p2p`) message by enforcing tenant and account boundaries, dispatching `/gateway`, `/user`, and `/password` commands, or replying with a guide card.
     *
     * @param event - Incoming private-chat `MessageEvent`.
     */
    async handleP2pMessage(event: MessageEvent): Promise<void> {
        const createCard = (): ReturnType<GatewayControlContext['config']['feishu']['createCard']> =>
            this.ctx.config.feishu.createCard();

        if (
            !this.tenantGuard.isTenantKeyAllowed(event.tenantKey) ||
            !this.tenantGuard.isTenantKeyAllowed(event.sender?.tenantKey)
        ) {
            await this.ctx.replyCardAndRecord(
                event.messageId,
                event.chatId,
                buildNoticeCard(
                    createCard,
                    '仅限企业内部用户使用',
                    'red',
                    '当前网关仅向本企业内部授权员工开放，外部租户账号无法使用。',
                ),
            );
            return;
        }

        const openId = event.sender?.openId?.trim();
        const userId = event.sender?.userId?.trim();
        const user = openId ? this.ctx.config.store.getUserByOpenId(openId) : undefined;
        const isAdmin = this.ctx.isSuperAdmin({ openId, userId, user });

        if (!user && !isAdmin) {
            await this.ctx.replyCardAndRecord(
                event.messageId,
                event.chatId,
                buildNoticeCard(
                    createCard,
                    '未开通 BugRCA 访问权限',
                    'red',
                    '当前仅限企业内部授权员工使用，需由超级管理员通过企业邮箱开通账号。如需开通或重发 Claim 口令，请联系超级管理员。',
                ),
            );
            return;
        }

        if (user && user.status === 'disabled' && !isAdmin) {
            await this.ctx.replyCardAndRecord(
                event.messageId,
                event.chatId,
                buildNoticeCard(
                    createCard,
                    '账号已被禁用',
                    'red',
                    '你的 BugRCA 网关账号当前处于禁用状态，请联系超级管理员恢复。',
                ),
            );
            return;
        }

        this.tenantGuard.latchTenantKeyIfTrusted(isAdmin, event.sender?.tenantKey ?? event.tenantKey);

        const rawText = (event.messageType === 'text' ? (event.text ?? '') : '').trim();
        const lower = rawText.toLowerCase();

        if (
            lower === '/gateway' ||
            lower === '/gw' ||
            lower.startsWith('/gateway ') ||
            lower.startsWith('/gw ')
        ) {
            if (!isAdmin) {
                await this.replyAccessDenied(event);
                return;
            }
            await this.handleGatewayStatusCommand(event);
            return;
        }

        if (lower === '/user' || lower.startsWith('/user ')) {
            if (!isAdmin) {
                await this.replyAccessDenied(event);
                return;
            }
            await this.adminUserHandler.handleUserCommand(event, rawText, openId ?? userId ?? 'admin');
            return;
        }

        if (lower === '/password' || lower.startsWith('/password ')) {
            if (!user) {
                await this.ctx.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    buildNoticeCard(
                        createCard,
                        '无法修改密码',
                        'orange',
                        '当前飞书账号尚未在网关中创建员工账号，请先通过 /user add 开通。',
                    ),
                );
                return;
            }
            await this.handlePasswordCommand(event, user, rawText);
            return;
        }

        const bindings = user ? this.ctx.config.store.listGroupBindings({ email: user.email }) : [];
        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildRegisteredP2pGuideCard(createCard, { user, isAdmin, bindings }),
        );
    }

    /**
     * Replies with a red access-denied notice card when a non-admin attempts a super-admin command.
     *
     * @param event - Incoming private-chat message event to reply to.
     */
    private async replyAccessDenied(event: MessageEvent): Promise<void> {
        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildNoticeCard(
                () => this.ctx.config.feishu.createCard(),
                '无操作权限',
                'red',
                '该管理指令仅限超级管理员使用，如有需要请联系企业管理员。',
            ),
        );
    }

    /**
     * Validates and applies a self-service `/password <newPassword>` update for an authenticated gateway user.
     * Requires the new password to be at least 6 characters with no whitespace.
     *
     * @param event - Incoming `/password` message event.
     * @param user - Gateway user record of the sender.
     * @param rawText - Trimmed raw message text starting with `/password`.
     */
    private async handlePasswordCommand(
        event: MessageEvent,
        user: GatewayUserRecord,
        rawText: string,
    ): Promise<void> {
        const createCard = (): ReturnType<GatewayControlContext['config']['feishu']['createCard']> =>
            this.ctx.config.feishu.createCard();
        const newPassword = rawText.slice('/password'.length).trim();
        if (newPassword.length < 6 || /\s/.test(newPassword)) {
            await this.ctx.replyCardAndRecord(
                event.messageId,
                event.chatId,
                buildNoticeCard(createCard, '密码格式不符合要求', 'orange', [
                    '新密码长度至少需要 6 位且不能包含空白字符。',
                    '用法示例：/password MyNewSecret123',
                ]),
            );
            return;
        }

        this.ctx.config.store.updateUserPassword(user.email, newPassword);
        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildNoticeCard(createCard, '网关密码已更新', 'green', [
                `账号：${user.email}`,
                '密码修改已立即生效（无需管理员审核）。请同步更新本地 bugrca.config.ts 中的 feishu.password 后重连。',
            ]),
        );
    }

    /**
     * Gathers live gateway runtime statistics and store counts, then replies with the `/gateway` status card.
     *
     * @param event - Incoming `/gateway` or `/gw` message event.
     */
    private async handleGatewayStatusCommand(event: MessageEvent): Promise<void> {
        const stats = this.ctx.config.getRuntimeStats();
        const activeBindings = this.ctx.config.store.listGroupBindings();
        const users = this.ctx.config.store.listUsers();
        await this.ctx.replyCardAndRecord(
            event.messageId,
            event.chatId,
            buildGatewayStatusCard(() => this.ctx.config.feishu.createCard(), {
                stats,
                pinnedTenantKey: this.tenantGuard.getExpectedTenantKey(),
                activeBindingsCount: activeBindings.length,
                usersCount: users.length,
            }),
        );
    }
}
