import { type WSConnectionStatus } from '@larksuiteoapi/node-sdk';
import {
    type BotAddedEvent,
    type CardActionEvent,
    type CardBuilder,
    type FeishuCardPayload,
    type FeishuEmailLookupEntry,
    type GroupRole,
    type MessageEvent,
    type ReceiverTarget,
    type SendMessageResult,
} from '../notification';
import { hasBotMention, parseGroupCommand } from '../session/feishu';
import { logger } from '../utils/logger';
import {
    type GatewayStore,
    type GatewayUserRecord,
    type GroupBindingRecord,
    generateRandomPassword,
    normalizeGatewayEmail,
} from './GatewayStore';
import { isEmailDomainAllowed, isValidCorporateEmail } from './config';

const log = logger.tag('GatewayControl');

export interface GatewayConnectionSnapshot {
    clientId: string;
    email: string;
    claimedChatIds: string[];
    connectedAt: string;
    lastHeartbeatAt: string;
}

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

export interface GatewayFeishuAdapter {
    replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<SendMessageResult>;
    sendCard(
        target: ReceiverTarget | undefined,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<SendMessageResult>;
    patchCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<void>;
    createCard(): CardBuilder;
    leaveGroup?: ((chatId: string) => Promise<void>) | undefined;
    lookupUserIdsByEmails?: ((emails: readonly string[]) => Promise<FeishuEmailLookupEntry[]>) | undefined;
}

export interface ForwardGroupMessageResult {
    delivered: boolean;
    reason?: 'offline' | 'user_disabled' | undefined;
}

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

function formatExpiry(iso: string): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) {
        return iso;
    }
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

/**
 * Coordinates all Feishu Proxy Gateway control-plane interactions for enterprise-internal
 * deployments across `p2p` super-admin provisioning/self-service and `group` `claim` / `member`
 * / tenant-isolation enforcement.
 */
export class GatewayControl {
    private readonly adminOpenIds: Set<string>;
    private readonly adminUserIds: Set<string>;
    private readonly adminEmails: Set<string>;
    private readonly allowedEmailDomains: readonly string[];
    private readonly explicitTenantKey: string | undefined;
    private pinnedTenantKey: string | undefined;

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
        this.allowedEmailDomains = config.allowedEmailDomains ?? [];
        const explicitTenant = config.allowedTenantKey?.trim();
        this.explicitTenantKey = explicitTenant && explicitTenant.length > 0 ? explicitTenant : undefined;
        this.pinnedTenantKey = this.explicitTenantKey;
    }

    /**
     * Adds an administrator `open_id` resolved dynamically (e.g. from `feishu.adminEmails`) at startup.
     */
    addResolvedAdminOpenId(openId: string): void {
        const trimmed = openId.trim();
        if (trimmed) {
            this.adminOpenIds.add(trimmed);
        }
    }

    getExpectedTenantKey(): string | undefined {
        return this.pinnedTenantKey;
    }

    getResolvedAdminOpenIds(): string[] {
        return Array.from(this.adminOpenIds);
    }

    private isTenantKeyAllowed(candidate: string | undefined): boolean {
        const trimmed = candidate?.trim();
        if (!trimmed || !this.pinnedTenantKey) {
            return true;
        }
        return trimmed === this.pinnedTenantKey;
    }

    private latchTenantKeyIfTrusted(isTrusted: boolean, candidate: string | undefined): void {
        if (!isTrusted || this.explicitTenantKey || this.pinnedTenantKey) {
            return;
        }
        const trimmed = candidate?.trim();
        if (trimmed) {
            this.pinnedTenantKey = trimmed;
            log.info(`Pinned enterprise tenant_key=${trimmed}`);
        }
    }

    private async attemptAutoLeave(chatId: string, reason: string): Promise<void> {
        log.warn(`${reason}; leaving group ${chatId}`);
        if (this.config.feishu.leaveGroup) {
            try {
                await this.config.feishu.leaveGroup(chatId);
            } catch (err) {
                log.warn(`Failed leaving group ${chatId}: ${String(err)}`);
            }
        }
    }

    async handleBotAdded(event: BotAddedEvent): Promise<void> {
        const chatId = event.chatId.trim();
        const operatorOpenId = event.operator?.openId?.trim();
        const operatorUserId = event.operator?.userId?.trim();

        if (event.external === true) {
            await this.attemptAutoLeave(chatId, `Rejected external Feishu group ${chatId} (external=true)`);
            return;
        }

        if (!this.isTenantKeyAllowed(event.tenantKey) || !this.isTenantKeyAllowed(event.operatorTenantKey)) {
            await this.attemptAutoLeave(
                chatId,
                `Rejected cross-tenant bot.added for group ${chatId} (tenantKey=${event.tenantKey ?? 'none'}, operatorTenantKey=${event.operatorTenantKey ?? 'none'})`,
            );
            return;
        }

        const operatorUser = operatorOpenId ? this.config.store.getUserByOpenId(operatorOpenId) : undefined;
        const isAdmin = this.isSuperAdmin({
            openId: operatorOpenId,
            userId: operatorUserId,
            user: operatorUser,
        });
        const authorized = isAdmin || (operatorUser !== undefined && operatorUser.status === 'enabled');

        if (!authorized) {
            await this.attemptAutoLeave(
                chatId,
                `Unauthorized bot.added in group ${chatId} by operator openId=${operatorOpenId ?? 'none'} userId=${operatorUserId ?? 'none'}`,
            );
            return;
        }

        this.latchTenantKeyIfTrusted(isAdmin, event.operatorTenantKey ?? event.tenantKey);

        const existingBinding = this.config.store.getGroupBinding(chatId);
        if (!existingBinding) {
            const card = this.config.feishu
                .createCard()
                .setTitle('BugRCA 已加入项目群', 'blue')
                .addMarkdown(
                    [
                        `当前群 Chat ID：${chatId}`,
                        '请群管理员发送 @机器人 claim 口令 完成首次绑定（绑定后首位兑换者将成为本群项目管理员）。',
                        '可随时发送 @机器人 id 查看本群 Chat ID。',
                    ].join('\n'),
                );
            try {
                await this.config.feishu.sendCard({ type: 'chat_id', id: chatId }, card);
            } catch (err) {
                log.debug(`Failed posting group welcome card to ${chatId}: ${String(err)}`);
            }
        }
    }

    async handleMessage(event: MessageEvent): Promise<void> {
        if (event.chatType === 'p2p') {
            await this.handleP2pMessage(event);
            return;
        }
        if (event.chatType === 'group') {
            await this.handleGroupMessage(event);
        }
    }

    async handleCardAction(event: CardActionEvent): Promise<Record<string, unknown> | undefined> {
        const value = event.actionValue;
        if (!value) {
            return undefined;
        }

        if (!this.isTenantKeyAllowed(event.tenantKey)) {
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

        if (role === 'collaborator' && value['kind'] !== 'bugrca_report_toggle') {
            return {
                toast: {
                    type: 'warning',
                    content: '仅群项目管理员可执行此操作',
                },
            };
        }

        const botOpenId = this.config.getBotOpenId();
        const enriched: CardActionEvent = {
            ...event,
            senderRole: role,
            ...(botOpenId !== undefined && { botOpenId }),
        };
        return this.config.forwardGroupCardAction(binding, enriched);
    }

    private isSuperAdmin(ids: {
        openId?: string | undefined;
        userId?: string | undefined;
        user?: GatewayUserRecord | undefined;
    }): boolean {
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
                ...(sent.rootId !== undefined && { rootId: sent.rootId }),
                ...(sent.threadId !== undefined && { threadId: sent.threadId }),
                email: 'gateway@system',
                source: 'gateway',
            });
        }
    }

    private async handleP2pMessage(event: MessageEvent): Promise<void> {
        if (!this.isTenantKeyAllowed(event.tenantKey) || !this.isTenantKeyAllowed(event.sender?.tenantKey)) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('仅限企业内部用户使用', 'red')
                    .addMarkdown('当前网关仅向本企业内部授权员工开放，外部租户账号无法使用。'),
            );
            return;
        }

        const openId = event.sender?.openId?.trim();
        const userId = event.sender?.userId?.trim();
        const user = openId ? this.config.store.getUserByOpenId(openId) : undefined;
        const isAdmin = this.isSuperAdmin({ openId, userId, user });

        if (!user && !isAdmin) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('未开通 BugRCA 访问权限', 'red')
                    .addMarkdown(
                        '当前仅限企业内部授权员工使用，需由超级管理员通过企业邮箱开通账号。如需开通或重发 Claim 口令，请联系超级管理员。',
                    ),
            );
            return;
        }

        if (user && user.status === 'disabled' && !isAdmin) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('账号已被禁用', 'red')
                    .addMarkdown('你的 BugRCA 网关账号当前处于禁用状态，请联系超级管理员恢复。'),
            );
            return;
        }

        this.latchTenantKeyIfTrusted(isAdmin, event.sender?.tenantKey ?? event.tenantKey);

        const rawText = (event.messageType === 'text' ? (event.text ?? '') : '').trim();
        const lower = rawText.toLowerCase();

        if (
            lower === '/gateway' ||
            lower === '/gw' ||
            lower.startsWith('/gateway ') ||
            lower.startsWith('/gw ')
        ) {
            if (!isAdmin) {
                await this.replyAccessDeniedP2p(event);
                return;
            }
            await this.handleAdminGatewayCommand(event);
            return;
        }

        if (lower === '/user' || lower.startsWith('/user ')) {
            if (!isAdmin) {
                await this.replyAccessDeniedP2p(event);
                return;
            }
            await this.handleAdminUserCommand(event, rawText, openId ?? userId ?? 'admin');
            return;
        }

        if (lower === '/password' || lower.startsWith('/password ')) {
            if (!user) {
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle('无法修改密码', 'orange')
                        .addMarkdown('当前飞书账号尚未在网关中创建员工账号，请先通过 /user add 开通。'),
                );
                return;
            }
            await this.handlePasswordCommand(event, user, rawText);
            return;
        }

        await this.replyRegisteredP2pGuide(event, user, isAdmin);
    }

    private async replyAccessDeniedP2p(event: MessageEvent): Promise<void> {
        await this.replyCardAndRecord(
            event.messageId,
            event.chatId,
            this.config.feishu
                .createCard()
                .setTitle('无操作权限', 'red')
                .addMarkdown('该管理指令仅限超级管理员使用，如有需要请联系企业管理员。'),
        );
    }

    private async replyRegisteredP2pGuide(
        event: MessageEvent,
        user: GatewayUserRecord | undefined,
        isAdmin: boolean,
    ): Promise<void> {
        const bindings = user ? this.config.store.listGroupBindings({ email: user.email }) : [];
        const boundList =
            bindings.length > 0
                ? bindings.map((b) => `- 群 Chat ID：${b.chatId}`).join('\n')
                : '- 暂未绑定项目群：将机器人拉入项目群后发送 @机器人 claim 口令 完成绑定';

        const card = this.config.feishu
            .createCard()
            .setTitle(isAdmin ? 'BugRCA 网关助手' : 'BugRCA 个人助手', 'blue')
            .setSubtitle(
                isAdmin
                    ? '私聊支持个人自助与企业网关管理，Bug 分析请在项目群内使用'
                    : '私聊用于账号自助管理，Bug 分析请在已绑定的项目群内进行',
            )
            .addHeaderTag(isAdmin ? '超级管理员' : '普通成员', isAdmin ? 'purple' : 'blue')
            .addMarkdown(
                [
                    '**已绑定的项目群**',
                    boundList,
                    '',
                    '**私聊自助指令**',
                    ...(user
                        ? ['- **/password 新密码**：直接修改自己的网关登录密码（无需审核）']
                        : [
                              '- **开通本人账号**：请先发送 /user add 你的企业邮箱（开通后可用 /password 改密）',
                          ]),
                    ...(isAdmin
                        ? []
                        : ['- **申请新 Claim 口令**：请联系超级管理员为你签发']),
                ].join('\n'),
            );

        if (isAdmin) {
            card.addDivider()
                .addMarkdown(
                    [
                        '**超级管理员 · 员工与群管理**',
                        '- **/user add 企业邮箱 [可选密码]**：开通员工并私聊下发凭据与 Claim',
                        '- **/user claim 邮箱 [分钟数]**：为已开通员工重新签发 2 次 Claim 口令',
                        '- **/user list**：查看已开通员工列表与飞书 OpenID 绑定',
                        '- **/user reset 邮箱 新密码**：重置指定员工登录密码',
                        '- **/user disable 邮箱** / **/user enable 邮箱**：禁用或启用账号',
                        '- **/user kick 邮箱**：强制断开该账号在线客户端',
                        '- **/user unbind 群ChatID**：解除指定项目群绑定',
                    ].join('\n'),
                )
                .addDivider()
                .addMarkdown(
                    [
                        '**超级管理员 · 运行状态**',
                        '- **/gateway** 或 **/gw**：查看飞书长连接、在线客户端与活跃群路由',
                    ].join('\n'),
                )
                .addNote(
                    '私聊不支持执行 Bug 分析；管理员本人如需使用客户端，可直接发送 /user add 自己的邮箱 开通凭据。',
                );
        } else {
            card.addNote('私聊不支持执行 Bug 分析，请进入项目群聊并 @机器人 发送指令。');
        }

        await this.replyCardAndRecord(event.messageId, event.chatId, card);
    }

    private async handlePasswordCommand(
        event: MessageEvent,
        user: GatewayUserRecord,
        rawText: string,
    ): Promise<void> {
        const newPassword = rawText.slice('/password'.length).trim();
        if (newPassword.length < 6 || /\s/.test(newPassword)) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('密码格式不符合要求', 'orange')
                    .addMarkdown(
                        [
                            '新密码长度至少需要 6 位且不能包含空白字符。',
                            '用法示例：/password MyNewSecret123',
                        ].join('\n'),
                    ),
            );
            return;
        }

        this.config.store.updateUserPassword(user.email, newPassword);
        await this.replyCardAndRecord(
            event.messageId,
            event.chatId,
            this.config.feishu
                .createCard()
                .setTitle('网关密码已更新', 'green')
                .addMarkdown(
                    [
                        `账号：${user.email}`,
                        '密码修改已立即生效（无需管理员审核）。请同步更新本地 bugrca.config.ts 中的 feishu.password 后重连。',
                    ].join('\n'),
                ),
        );
    }

    private async sendInternalOnboardingDm(input: {
        openId: string;
        email: string;
        initialPassword: string;
        claimToken: string;
        expiresAt: string;
    }): Promise<boolean> {
        const credentialLines = [
            '**账号与绑定凭据**',
            `- 网关地址：${this.config.publicGatewayUrl}`,
            `- 登录邮箱：${input.email}`,
            `- 绑定飞书 OpenID：${input.openId}`,
            `- 初始密码：${input.initialPassword}（可在私聊通过 /password 新密码 自助修改）`,
            `- 群绑定 Claim 口令：${input.claimToken}`,
            `- 口令限制：最多使用 2 次（有效期至 ${formatExpiry(input.expiresAt)}），仅限你本人飞书账号兑换`,
        ];
        const stepLines = [
            '**群聊绑定与接入步骤**',
            '1. 创建内部项目群并将 BugRCA 机器人拉入群中；',
            '2. 群内发送 @机器人 id 获取群 Chat ID，填入本地 bugrca.config.ts 的 feishu.defaultChatId；',
            `3. 群内发送 @机器人 claim ${input.claimToken}（你将成为该群项目管理员）；`,
            '4. 配置好本地 bugrca.config.ts（gatewayUrl、email、password、defaultChatId）后启动客户端。',
        ];
        try {
            await this.config.feishu.sendCard(
                { type: 'open_id', id: input.openId },
                this.config.feishu
                    .createCard()
                    .setTitle('BugRCA 企业账号已开通', 'green')
                    .addHeaderTag('内部员工', 'green')
                    .addMarkdown(credentialLines.join('\n'))
                    .addDivider()
                    .addMarkdown(stepLines.join('\n'))
                    .addNote('请妥善保管账号凭据，仅限企业内部项目使用。'),
            );
            return true;
        } catch (err) {
            log.warn(`Failed sending onboarding DM to ${input.openId}: ${String(err)}`);
            return false;
        }
    }

    private async sendDirectClaimCard(
        openId: string,
        email: string,
        claimToken: string,
        expiresAt: string,
    ): Promise<boolean> {
        try {
            await this.config.feishu.sendCard(
                { type: 'open_id', id: openId },
                this.config.feishu
                    .createCard()
                    .setTitle('收到新的群绑定 Claim 口令', 'green')
                    .addMarkdown(
                        [
                            `- 网关账号：${email}`,
                            `- 绑定飞书 OpenID：${openId}`,
                            `- Claim 口令（最多 2 次有效）：${claimToken}`,
                            `- 过期时间：${formatExpiry(expiresAt)}`,
                            `- 在目标项目群内发送 @机器人 claim ${claimToken} 即可完成绑定。`,
                        ].join('\n'),
                    ),
            );
            return true;
        } catch (err) {
            log.warn(`Failed sending direct claim DM to ${openId}: ${String(err)}`);
            return false;
        }
    }

    private async handleAdminGatewayCommand(event: MessageEvent): Promise<void> {
        const stats = this.config.getRuntimeStats();
        const activeBindings = this.config.store.listGroupBindings();
        const users = this.config.store.listUsers();
        const connLines =
            stats.connections.length > 0
                ? stats.connections.map(
                      (c) =>
                          `- ${c.email}（${c.clientId}）：路由群=${c.claimedChatIds.join(', ') || '无'}`,
                  )
                : ['- 当前无在线客户端连接'];

        const markdown = [
            `- 飞书长连接状态：${String(stats.wsState)}`,
            `- 企业租户约束：${this.pinnedTenantKey ?? '未锁定（待超管首条事件或配置指定）'}`,
            `- 在线唯一用户数：${stats.uniqueOnlineUsers}（在线连接数：${stats.onlineConnections}）`,
            stats.onlineUserEmails.length > 0
                ? `- 在线账号：${stats.onlineUserEmails.join(', ')}`
                : '- 在线账号：无',
            `- 活跃群路由数：${stats.activeGroupRoutes}（数据库有效群绑定：${activeBindings.length}，内部账号数：${users.length}）`,
            `- 统计指标：鉴权/冲突拒绝=${stats.rejectedCount}，卡片回调超时=${stats.timeoutCount}`,
            '',
            '### 在线连接明细',
            ...connLines,
        ].join('\n');

        await this.replyCardAndRecord(
            event.messageId,
            event.chatId,
            this.config.feishu.createCard().setTitle('BugRCA 网关运行状态', 'blue').addMarkdown(markdown),
        );
    }

    private async lookupInternalOpenId(email: string): Promise<{
        ok: true;
        openId: string;
    } | {
        ok: false;
        reason: 'missing_lookup' | 'lookup_failed' | 'not_found';
        detail?: string;
    }> {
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

    private async handleAdminUserCommand(
        event: MessageEvent,
        rawText: string,
        adminActor: string,
    ): Promise<void> {
        const tokens = rawText.trim().split(/\s+/);
        const sub = tokens[1]?.toLowerCase();

        switch (sub) {
            case 'add': {
                const rawEmail = tokens[2];
                const explicitPassword = tokens[3];
                if (!rawEmail || !isValidCorporateEmail(rawEmail) || tokens.length > 4) {
                    await this.replyAdminUserHelp(event, '用法：/user add 企业邮箱 [可选初始密码]');
                    return;
                }
                const email = normalizeGatewayEmail(rawEmail);
                if (!isEmailDomainAllowed(email, this.allowedEmailDomains)) {
                    await this.replyCardAndRecord(
                        event.messageId,
                        event.chatId,
                        this.config.feishu
                            .createCard()
                            .setTitle('邮箱域名不在企业允许范围内', 'red')
                            .addMarkdown(
                                `仅允许添加企业域名邮箱（${this.allowedEmailDomains.join(', ')}），已拒绝 ${email}。`,
                            ),
                    );
                    return;
                }
                if (this.config.store.getUserByEmail(email)) {
                    await this.replyCardAndRecord(
                        event.messageId,
                        event.chatId,
                        this.config.feishu
                            .createCard()
                            .setTitle('创建用户失败', 'orange')
                            .addMarkdown(`账号 ${email} 已存在。`),
                    );
                    return;
                }

                const lookup = await this.lookupInternalOpenId(email);
                if (!lookup.ok) {
                    const detailMsg =
                        lookup.reason === 'lookup_failed'
                            ? `查询企业通讯录失败（${lookup.detail ?? '未知错误'}），未创建账号。`
                            : '未能在企业飞书通讯录中找到该邮箱对应的内部员工 OpenID（请确认邮箱拼写、机器人 contact:user.id:readonly 权限及应用可用范围），未创建账号。';
                    await this.replyCardAndRecord(
                        event.messageId,
                        event.chatId,
                        this.config.feishu
                            .createCard()
                            .setTitle('企业员工身份校验未通过', 'red')
                            .addMarkdown(detailMsg),
                    );
                    return;
                }

                if (this.config.store.getUserByOpenId(lookup.openId)) {
                    await this.replyCardAndRecord(
                        event.messageId,
                        event.chatId,
                        this.config.feishu
                            .createCard()
                            .setTitle('创建用户失败', 'orange')
                            .addMarkdown(`飞书员工 ${lookup.openId} 已绑定其他网关账号。`),
                    );
                    return;
                }

                const initialPassword = explicitPassword ?? generateRandomPassword();
                const user = this.config.store.createUser({
                    email,
                    password: initialPassword,
                    feishuOpenId: lookup.openId,
                });
                const claim = this.config.store.createClaimToken({
                    email: user.email,
                    ttlMs: this.config.claimTtlMs,
                    maxUses: 2,
                    createdBy: adminActor,
                });
                const dmSent = await this.sendInternalOnboardingDm({
                    openId: lookup.openId,
                    email: user.email,
                    initialPassword,
                    claimToken: claim.token,
                    expiresAt: claim.expiresAt,
                });

                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle('已开通内部员工账号', 'green')
                        .addMarkdown(
                            [
                                `- 邮箱：${user.email}`,
                                `- 员工 OpenID：${lookup.openId}`,
                                `- 初始 Claim 口令（最多 2 次）：${claim.token}`,
                                `- 口令过期时间：${formatExpiry(claim.expiresAt)}`,
                                dmSent
                                    ? '- 已主动私聊将登录配置与 Claim 口令发送给该同事（无需提前私聊机器人）。'
                                    : '- 账号已创建，但主动私聊投递失败，请确认同事在应用可用范围内后转交配置。',
                            ].join('\n'),
                        ),
                );
                return;
            }
            case 'claim': {
                const rawEmail = tokens[2];
                const rawMinutes = tokens[3];
                if (!rawEmail || !isValidCorporateEmail(rawEmail)) {
                    await this.replyAdminUserHelp(event, '用法：/user claim 邮箱 [有效分钟数]');
                    return;
                }
                const email = normalizeGatewayEmail(rawEmail);
                let user = this.config.store.getUserByEmail(email);
                if (!user) {
                    await this.replyCardAndRecord(
                        event.messageId,
                        event.chatId,
                        this.config.feishu
                            .createCard()
                            .setTitle('未找到用户', 'orange')
                            .addMarkdown(`账号 ${email} 不存在。`),
                    );
                    return;
                }
                if (user.status !== 'enabled') {
                    await this.replyCardAndRecord(
                        event.messageId,
                        event.chatId,
                        this.config.feishu
                            .createCard()
                            .setTitle('账号已禁用', 'orange')
                            .addMarkdown(`账号 ${user.email} 当前处于禁用状态，请先执行 /user enable。`),
                    );
                    return;
                }

                let ttlMs = this.config.claimTtlMs;
                if (rawMinutes !== undefined) {
                    const mins = Number(rawMinutes);
                    if (!Number.isFinite(mins) || mins <= 0) {
                        await this.replyAdminUserHelp(event, '有效分钟数必须为正数。');
                        return;
                    }
                    ttlMs = Math.round(mins * 60_000);
                }

                if (!user.feishuOpenId) {
                    const lookup = await this.lookupInternalOpenId(user.email);
                    if (lookup.ok && !this.config.store.getUserByOpenId(lookup.openId)) {
                        user = this.config.store.bindUserFeishuOpenId(user.email, lookup.openId) ?? user;
                    }
                }

                const claim = this.config.store.createClaimToken({
                    email: user.email,
                    ttlMs,
                    maxUses: 2,
                    createdBy: adminActor,
                });
                const dmTargetOpenId = user.feishuOpenId;
                let dmSent = false;
                if (dmTargetOpenId) {
                    dmSent = await this.sendDirectClaimCard(
                        dmTargetOpenId,
                        user.email,
                        claim.token,
                        claim.expiresAt,
                    );
                }
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle('已签发 Claim 口令', 'green')
                        .addMarkdown(
                            [
                                `- 邮箱：${user.email}`,
                                `- 绑定飞书 OpenID：${user.feishuOpenId ?? '未绑定'}`,
                                `- Claim 口令（最多 2 次）：${claim.token}`,
                                `- 过期时间：${formatExpiry(claim.expiresAt)}`,
                                dmSent
                                    ? `- 已通过私聊主动推送给 ${dmTargetOpenId}`
                                    : '- 未能主动推送私聊，请将该口令发送给用户。',
                            ].join('\n'),
                        ),
                );
                return;
            }
            case 'list': {
                const users = this.config.store.listUsers();
                const bindings = this.config.store.listGroupBindings();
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
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle(`网关用户列表（共 ${users.length} 人）`, 'blue')
                        .addMarkdown(lines.join('\n')),
                );
                return;
            }
            case 'reset': {
                const email = tokens[2];
                const newPw = tokens[3];
                if (!email || !newPw) {
                    await this.replyAdminUserHelp(event, '用法：/user reset 邮箱 新密码');
                    return;
                }
                const updated = this.config.store.updateUserPassword(email, newPw);
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle(updated ? '已重置密码' : '未找到用户', updated ? 'green' : 'orange')
                        .addMarkdown(updated ? `账号 ${updated.email} 密码已重置。` : `账号 ${email} 不存在。`),
                );
                return;
            }
            case 'disable':
            case 'enable': {
                const email = tokens[2];
                if (!email) {
                    await this.replyAdminUserHelp(event, `用法：/user ${sub} 邮箱`);
                    return;
                }
                const status = sub === 'disable' ? 'disabled' : 'enabled';
                const updated = this.config.store.setUserStatus(email, status);
                let kicked = 0;
                if (updated && status === 'disabled' && this.config.onKickUser) {
                    kicked = await this.config.onKickUser(updated.email, 'Account disabled by administrator');
                }
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle(
                            updated ? (status === 'disabled' ? '已禁用账号' : '已启用账号') : '未找到用户',
                            updated ? 'green' : 'orange',
                        )
                        .addMarkdown(
                            updated
                                ? `账号 ${updated.email} 状态已设为 ${status}${kicked > 0 ? `（已踢出 ${kicked} 个在线连接）` : ''}。`
                                : `账号 ${email} 不存在。`,
                        ),
                );
                return;
            }
            case 'kick': {
                const email = tokens[2];
                if (!email) {
                    await this.replyAdminUserHelp(event, '用法：/user kick 邮箱');
                    return;
                }
                const kicked = this.config.onKickUser
                    ? await this.config.onKickUser(email, 'Kicked by administrator')
                    : 0;
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle('已执行客户端下线', 'blue')
                        .addMarkdown(`账号 ${email} 共断开 ${kicked} 个在线连接。`),
                );
                return;
            }
            case 'unbind': {
                const targetChatId = tokens[2];
                if (!targetChatId) {
                    await this.replyAdminUserHelp(event, '用法：/user unbind 群ChatID');
                    return;
                }
                const unbound = this.config.store.unbindGroup(targetChatId);
                if (unbound) {
                    this.config.onUnbindGroup?.(targetChatId);
                }
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle(unbound ? '已解绑项目群' : '未找到活跃群绑定', unbound ? 'green' : 'orange')
                        .addMarkdown(
                            unbound
                                ? `群 ${targetChatId} 已解绑并清理协作者列表，后续可重新使用 Claim 绑定。`
                                : `群 ${targetChatId} 当前无有效绑定。`,
                        ),
                );
                return;
            }
            default:
                await this.replyAdminUserHelp(event);
        }
    }

    private async replyAdminUserHelp(event: MessageEvent, notice?: string): Promise<void> {
        const card = this.config.feishu
            .createCard()
            .setTitle('超级管理员指令参考', notice ? 'orange' : 'blue')
            .addHeaderTag('超级管理员', 'purple');

        if (notice) {
            card.addMarkdown(notice).addDivider();
        }

        card.addMarkdown(
            [
                '**账号开通与口令**',
                '- **/user add 企业邮箱 [可选密码]**：开通员工并私聊发送凭据与 Claim',
                '- **/user claim 邮箱 [有效分钟数]**：签发新的 2 次有效 Claim 口令',
                '- **/user list**：查看员工账号与飞书 OpenID 绑定',
                '- **/user reset 邮箱 新密码**：重置指定账号密码',
                '- **/user disable 邮箱** / **/user enable 邮箱**：禁用或恢复账号',
                '- **/user kick 邮箱**：断开指定账号的在线客户端',
                '- **/user unbind 群ChatID**：解除指定项目群绑定',
            ].join('\n'),
        )
            .addDivider()
            .addMarkdown('**网关状态**\n- **/gateway** 或 **/gw**：查看飞书长连接与在线路由统计')
            .addNote('提示：管理指令仅限在私聊中发送；普通用户私聊仅支持 /password 改密。');

        await this.replyCardAndRecord(event.messageId, event.chatId, card);
    }

    private async handleGroupMessage(event: MessageEvent): Promise<void> {
        const botOpenId = this.config.getBotOpenId();
        const botMentioned = hasBotMention(event, botOpenId);
        const outboundReply = !botMentioned
            ? this.config.store.findOutboundMessageForReply({
                  parentId: event.parentId,
                  rootId: event.rootId,
                  threadId: event.threadId,
              })
            : undefined;

        if (!botMentioned && !outboundReply) {
            return;
        }

        if (!this.isTenantKeyAllowed(event.tenantKey) || !this.isTenantKeyAllowed(event.sender?.tenantKey)) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('非本企业内部成员', 'red')
                    .addMarkdown('仅限本企业内部成员与内部项目群使用 BugRCA，已拒绝来自外部租户的请求。'),
            );
            return;
        }

        const senderOpenId = event.sender?.openId?.trim();
        const senderUserId = event.sender?.userId?.trim();
        const senderUser = senderOpenId ? this.config.store.getUserByOpenId(senderOpenId) : undefined;
        const isAdmin = this.isSuperAdmin({ openId: senderOpenId, userId: senderUserId, user: senderUser });
        this.latchTenantKeyIfTrusted(isAdmin, event.sender?.tenantKey ?? event.tenantKey);

        const parsed = botMentioned
            ? parseGroupCommand(
                  {
                      ...event,
                      ...(botOpenId !== undefined && { botOpenId }),
                  },
                  { botOpenId },
              )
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
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('Claim 命令格式提示', 'orange')
                    .addMarkdown('请使用格式：@机器人 claim 口令（需在 2 次使用限制及有效期内完成绑定）'),
            );
            return;
        }

        if (parsed?.kind === 'member') {
            await this.handleGroupMemberCommand(event, parsed, senderOpenId);
            return;
        }

        if (
            parsed?.kind === 'invalid' &&
            (parsed.reason === 'invalid_member_command' || parsed.reason === 'missing_member_target')
        ) {
            const binding = this.config.store.getGroupBinding(event.chatId);
            if (!binding) {
                await this.replyUnboundGroupDeniedOrNotice(event, senderOpenId, senderUserId);
                return;
            }
            const role = senderOpenId
                ? this.config.store.getGroupMemberRole(event.chatId, senderOpenId)
                : undefined;
            if (role !== 'owner') {
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle('权限不足（仅群项目管理员可执行）', 'orange')
                        .addMarkdown('仅当前群的项目管理员（Owner）可管理群成员。'),
                );
                return;
            }
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('成员管理格式提示', 'orange')
                    .addMarkdown(
                        [
                            '支持以下成员管理命令：',
                            '- @机器人 member add @同事',
                            '- @机器人 member remove @同事',
                            '- @机器人 member list',
                        ].join('\n'),
                    ),
            );
            return;
        }

        const binding = this.config.store.getGroupBinding(event.chatId);
        if (!binding) {
            await this.replyUnboundGroupDeniedOrNotice(event, senderOpenId, senderUserId);
            return;
        }

        const ownerAccount = this.config.store.getUserByEmail(binding.email);
        if (!ownerAccount || ownerAccount.status !== 'enabled') {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('关联网关账号不可用', 'red')
                    .addMarkdown(`群绑定的账号 ${binding.email} 已被禁用或不存在，请联系超级管理员。`),
            );
            return;
        }

        const role: GroupRole | undefined = senderOpenId
            ? this.config.store.getGroupMemberRole(event.chatId, senderOpenId)
            : undefined;
        if (!role) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('无操作权限', 'orange')
                    .addMarkdown(
                        '你尚未被添加为本群 BugRCA 授权成员。请联系群项目管理员发送 @机器人 member add @你 进行授权。',
                    ),
            );
            return;
        }

        const enriched: MessageEvent = {
            ...event,
            senderRole: role,
            ...(botOpenId !== undefined && { botOpenId }),
        };
        const forwarded = await this.config.forwardGroupMessage(binding, enriched);
        if (!forwarded.delivered) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('本地 BugRCA 客户端当前离线', 'orange')
                    .addMarkdown(
                        [
                            `当前群（${binding.chatId}）对应的本地 BugRCA 客户端尚未连接到网关（绑定账号：${binding.email}）。`,
                            '请群项目管理员启动或重连本地程序后重试。',
                        ].join('\n'),
                    ),
            );
        }
    }

    private async replyUnboundGroupDeniedOrNotice(
        event: MessageEvent,
        senderOpenId: string | undefined,
        senderUserId: string | undefined,
    ): Promise<void> {
        const senderUser = senderOpenId ? this.config.store.getUserByOpenId(senderOpenId) : undefined;
        const canBootstrap =
            this.isSuperAdmin({ openId: senderOpenId, userId: senderUserId, user: senderUser }) ||
            (senderUser !== undefined && senderUser.status === 'enabled');
        if (!canBootstrap) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('当前群未绑定且无操作权限', 'orange')
                    .addMarkdown('当前仅限管理员开通权限的企业内部员工使用，请联系超级管理员开通账号并获取 Claim 口令。'),
            );
            return;
        }
        await this.replyCardAndRecord(
            event.messageId,
            event.chatId,
            this.config.feishu
                .createCard()
                .setTitle('当前群尚未绑定 BugRCA 实例', 'blue')
                .addMarkdown(
                    [
                        `当前群 Chat ID：${event.chatId}`,
                        '请发送 @机器人 claim 口令 完成群绑定（可使用 @机器人 id 随时查看群 Chat ID）。',
                    ].join('\n'),
                ),
        );
    }

    private async handleGroupIdCommand(
        event: MessageEvent,
        senderOpenId: string | undefined,
        senderUserId: string | undefined,
    ): Promise<void> {
        const binding = this.config.store.getGroupBinding(event.chatId);
        if (binding) {
            const role = senderOpenId
                ? this.config.store.getGroupMemberRole(event.chatId, senderOpenId)
                : undefined;
            if (!role) {
                await this.replyCardAndRecord(
                    event.messageId,
                    event.chatId,
                    this.config.feishu
                        .createCard()
                        .setTitle('无操作权限', 'orange')
                        .addMarkdown('你不是该已绑定项目群的授权成员，无法查看群配置信息。'),
                );
                return;
            }
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('当前项目群信息', 'blue')
                    .addMarkdown(
                        [
                            `- Chat ID：${binding.chatId}`,
                            `- 绑定账号：${binding.email}`,
                            `- 项目管理员 OpenID：${binding.ownerOpenId}`,
                            `- 你的当前角色：${role}`,
                        ].join('\n'),
                    ),
            );
            return;
        }

        const senderUser = senderOpenId ? this.config.store.getUserByOpenId(senderOpenId) : undefined;
        const canBootstrap =
            this.isSuperAdmin({ openId: senderOpenId, userId: senderUserId, user: senderUser }) ||
            (senderUser !== undefined && senderUser.status === 'enabled');
        if (!canBootstrap) {
            await this.replyUnboundGroupDeniedOrNotice(event, senderOpenId, senderUserId);
            return;
        }

        await this.replyCardAndRecord(
            event.messageId,
            event.chatId,
            this.config.feishu
                .createCard()
                .setTitle('当前群 Chat ID', 'blue')
                .addMarkdown(
                    [
                        `- Chat ID：${event.chatId}`,
                        '- 绑定状态：尚未绑定',
                        '- 请发送 @机器人 claim 口令 完成群绑定，并将上述 Chat ID 填入本地 bugrca.config.ts 的 feishu.defaultChatId。',
                    ].join('\n'),
                ),
        );
    }

    private async handleGroupClaimCommand(
        event: MessageEvent,
        token: string,
        senderOpenId: string | undefined,
        senderUserId: string | undefined,
    ): Promise<void> {
        if (!senderOpenId) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('绑定失败', 'red')
                    .addMarkdown('未识别到你的飞书 OpenID，无法执行 Claim 绑定。'),
            );
            return;
        }

        const redeemed = this.config.store.redeemClaimToken({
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
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('群绑定失败', 'orange')
                    .addMarkdown(msgMap[redeemed.reason]),
            );
            return;
        }

        await this.replyCardAndRecord(
            event.messageId,
            event.chatId,
            this.config.feishu
                .createCard()
                .setTitle('项目群绑定成功', 'green')
                .addMarkdown(
                    [
                        `- 群 Chat ID：${redeemed.binding.chatId}`,
                        `- 绑定网关账号：${redeemed.binding.email}`,
                        `- 群项目管理员（Owner）：${redeemed.binding.ownerOpenId}`,
                        `- 该口令剩余可用次数：${redeemed.remainingUses}`,
                        '',
                        '后续可发送 @机器人 help 查看群内可用指令，或通过 @机器人 member add @同事 授权内部协作者。',
                    ].join('\n'),
                ),
        );
    }

    private async handleGroupMemberCommand(
        event: MessageEvent,
        parsed: Extract<ReturnType<typeof parseGroupCommand>, { kind: 'member' }>,
        senderOpenId: string | undefined,
    ): Promise<void> {
        const binding = this.config.store.getGroupBinding(event.chatId);
        if (!binding) {
            await this.replyUnboundGroupDeniedOrNotice(event, senderOpenId, event.sender?.userId);
            return;
        }

        const role = senderOpenId
            ? this.config.store.getGroupMemberRole(event.chatId, senderOpenId)
            : undefined;
        if (role !== 'owner') {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle('权限不足（仅群项目管理员可执行）', 'orange')
                    .addMarkdown('仅当前群的项目管理员（Owner）可管理成员权限。'),
            );
            return;
        }

        if (parsed.action === 'list') {
            const members = this.config.store.listGroupMembers(event.chatId);
            const lines = members.map((m) => {
                const label = m.role === 'owner' ? '项目管理员' : '协作者';
                const namePart = m.displayName ? ` (${m.displayName})` : '';
                return `- [${label}] ${m.openId}${namePart}`;
            });
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle(`本群授权成员列表（${members.length}）`, 'blue')
                    .addMarkdown(lines.join('\n')),
            );
            return;
        }

        const targets: Array<{ openId: string; userId?: string; displayName?: string }> = [];
        const rejectedReasons: string[] = [];

        for (const mention of parsed.targetMentions) {
            const label = mention.name || mention.openId || mention.key;
            if (parsed.action === 'add' && !this.isTenantKeyAllowed(mention.tenantKey)) {
                rejectedReasons.push(`- 拒绝外部租户成员：${label}`);
                continue;
            }
            if (mention.openId?.trim()) {
                targets.push({
                    openId: mention.openId.trim(),
                    ...(mention.userId !== undefined && { userId: mention.userId }),
                    ...(mention.name !== undefined && { displayName: mention.name }),
                });
            }
        }

        for (const rawId of parsed.targetIdentifiers) {
            const trimmed = rawId.trim();
            if (trimmed.startsWith('ou_')) {
                targets.push({ openId: trimmed });
            } else if (isValidCorporateEmail(trimmed)) {
                const normalizedEmail = normalizeGatewayEmail(trimmed);
                if (!isEmailDomainAllowed(normalizedEmail, this.allowedEmailDomains)) {
                    rejectedReasons.push(`- 拒绝非企业域名邮箱：${normalizedEmail}`);
                    continue;
                }
                const byEmail = this.config.store.getUserByEmail(normalizedEmail);
                if (byEmail?.feishuOpenId) {
                    targets.push({ openId: byEmail.feishuOpenId });
                } else {
                    const lookup = await this.lookupInternalOpenId(normalizedEmail);
                    if (lookup.ok) {
                        targets.push({ openId: lookup.openId });
                    } else {
                        rejectedReasons.push(`- 未在企业通讯录查到成员：${normalizedEmail}`);
                    }
                }
            }
        }

        if (targets.length === 0) {
            await this.replyCardAndRecord(
                event.messageId,
                event.chatId,
                this.config.feishu
                    .createCard()
                    .setTitle(rejectedReasons.length > 0 ? '成员校验未通过' : '未识别到目标成员', 'orange')
                    .addMarkdown(
                        rejectedReasons.length > 0
                            ? rejectedReasons.join('\n')
                            : '请直接 @内部同事（例如 @机器人 member add @张三）或提供其 ou_ 开头的 OpenID。',
                    ),
            );
            return;
        }

        const results: string[] = [...rejectedReasons];
        for (const target of targets) {
            if (parsed.action === 'add') {
                const added = this.config.store.addGroupMember({
                    chatId: event.chatId,
                    openId: target.openId,
                    ...(target.userId !== undefined && { userId: target.userId }),
                    ...(target.displayName !== undefined && { displayName: target.displayName }),
                    addedByOpenId: senderOpenId!,
                });
                const label = target.displayName ? `${target.displayName} (${target.openId})` : target.openId;
                results.push(
                    added.ok ? `- 已添加协作者：${label}` : `- 保留为项目管理员：${label}`,
                );
            } else {
                const removed = this.config.store.removeGroupMember(event.chatId, target.openId);
                const label = target.displayName ? `${target.displayName} (${target.openId})` : target.openId;
                if (removed.ok) {
                    results.push(`- 已移除协作者：${label}`);
                } else if (removed.reason === 'cannot_remove_owner') {
                    results.push(`- 无法移除项目管理员本人：${label}`);
                } else {
                    results.push(`- 未在授权名单中：${label}`);
                }
            }
        }

        await this.replyCardAndRecord(
            event.messageId,
            event.chatId,
            this.config.feishu
                .createCard()
                .setTitle(parsed.action === 'add' ? '成员授权已更新' : '成员移除已处理', 'green')
                .addMarkdown(results.join('\n')),
        );
    }
}
