import { type CardBuilder, type CardColorTheme, type GroupRole } from '@bugrca/shared';
import { formatLocalTimestamp } from '@bugrca/shared';
import { type GatewayUserRecord, type GroupBindingRecord } from '../store';
import { type GatewayRuntimeStats } from './types';

/**
 * Builds a generic Feishu notice card with a title, header color theme, and markdown body.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param title - Card header title.
 * @param color - Card header color theme.
 * @param markdown - Markdown body string or array of lines joined with newlines.
 * @returns The populated `CardBuilder` instance.
 */
export function buildNoticeCard(
    createCard: () => CardBuilder,
    title: string,
    color: CardColorTheme,
    markdown: string | readonly string[],
): CardBuilder {
    const body = typeof markdown === 'string' ? markdown : markdown.join('\n');
    const templateColor: CardColorTheme = color === 'blue' || color === 'default' ? 'wathet' : color;
    const icon =
        templateColor === 'red' || templateColor === 'orange'
            ? 'warning_outlined'
            : templateColor === 'green'
              ? 'done_outlined'
              : 'info_outlined';
    return createCard()
        .setTitle(title, templateColor)
        .setIcon(icon, templateColor)
        .setWidthMode('default')
        .addMarkdown(body);
}

/**
 * Builds the welcome card posted when the bot joins an unbound internal project group.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param chatId - Feishu group `chatId` displayed for configuration and binding.
 * @returns The populated welcome `CardBuilder` instance.
 */
export function buildGroupWelcomeCard(
    createCard: () => CardBuilder,
    chatId: string,
): CardBuilder {
    return buildNoticeCard(createCard, 'BugRCA 已加入项目群', 'blue', [
        `当前群 Chat ID：${chatId}`,
        '请群管理员发送 @机器人 claim 口令 完成首次绑定（绑定后首位兑换者将成为本群项目管理员）。',
        '可随时发送 @机器人 id 查看本群 Chat ID。',
    ]);
}

/**
 * Builds the private-chat guide card tailored to a registered employee or super-admin, listing bound groups and available self-service or admin commands.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param params - Context containing the optional gateway `user` record, `isAdmin` flag, and active group `bindings`.
 * @returns The populated private-chat guide `CardBuilder` instance.
 */
export function buildRegisteredP2pGuideCard(
    createCard: () => CardBuilder,
    params: {
        user: GatewayUserRecord | undefined;
        isAdmin: boolean;
        bindings: readonly GroupBindingRecord[];
    },
): CardBuilder {
    const { user, isAdmin, bindings } = params;
    const boundList =
        bindings.length > 0
            ? bindings.map((b) => `- 群 Chat ID：${b.chatId}`).join('\n')
            : '- 暂未绑定项目群：将机器人拉入项目群后发送 @机器人 claim 口令 完成绑定';

    const card = createCard()
        .setTitle(isAdmin ? 'BugRCA 网关助手' : 'BugRCA 个人助手', 'wathet')
        .setIcon('setting_outlined', 'wathet')
        .setWidthMode('default')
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
                ...(isAdmin ? [] : ['- **申请新 Claim 口令**：请联系超级管理员为你签发']),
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

    return card;
}

/**
 * Builds the onboarding direct-message card containing gateway URL, login credentials, claim token, and group-binding steps for a newly added employee.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param input - Onboarding details including `publicGatewayUrl`, `openId`, `email`, `initialPassword`, `claimToken`, and `expiresAt`.
 * @returns The populated onboarding `CardBuilder` instance.
 */
export function buildInternalOnboardingDmCard(
    createCard: () => CardBuilder,
    input: {
        publicGatewayUrl: string;
        openId: string;
        email: string;
        initialPassword: string;
        claimToken: string;
        expiresAt: string;
    },
): CardBuilder {
    const credentialLines = [
        '**账号与绑定凭据**',
        `- 网关地址：${input.publicGatewayUrl}`,
        `- 登录邮箱：${input.email}`,
        `- 绑定飞书 OpenID：${input.openId}`,
        `- 初始密码：${input.initialPassword}（可在私聊通过 /password 新密码 自助修改）`,
        `- 群绑定 Claim 口令：${input.claimToken}`,
        `- 口令限制：最多使用 2 次（有效期至 ${formatLocalTimestamp(input.expiresAt)}），仅限你本人飞书账号兑换`,
    ];
    const stepLines = [
        '**群聊绑定与接入步骤**',
        '1. 创建内部项目群并将 BugRCA 机器人拉入群中；',
        '2. 群内发送 @机器人 id 获取群 Chat ID，填入本地 bugrca.config.ts 的 feishu.defaultChatId；',
        `3. 群内发送 @机器人 claim ${input.claimToken}（你将成为该群项目管理员）；`,
        '4. 配置好本地 bugrca.config.ts（gatewayUrl、email、password、defaultChatId）后启动客户端。',
    ];
    return createCard()
        .setTitle('BugRCA 企业账号已开通', 'green')
        .setIcon('done_outlined', 'green')
        .setWidthMode('default')
        .addHeaderTag('内部员工', 'green')
        .addMarkdown(credentialLines.join('\n'))
        .addDivider()
        .addMarkdown(stepLines.join('\n'))
        .addNote('请妥善保管账号凭据，仅限企业内部项目使用。');
}

/**
 * Builds a direct-message card delivering a re-issued group-binding claim token to an existing employee.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param input - Claim delivery payload containing `openId`, `email`, `claimToken`, and `expiresAt`.
 * @returns The populated claim delivery `CardBuilder` instance.
 */
export function buildDirectClaimCard(
    createCard: () => CardBuilder,
    input: { openId: string; email: string; claimToken: string; expiresAt: string },
): CardBuilder {
    return buildNoticeCard(createCard, '收到新的群绑定 Claim 口令', 'green', [
        `- 网关账号：${input.email}`,
        `- 绑定飞书 OpenID：${input.openId}`,
        `- Claim 口令（最多 2 次有效）：${input.claimToken}`,
        `- 过期时间：${formatLocalTimestamp(input.expiresAt)}`,
        `- 在目标项目群内发送 @机器人 claim ${input.claimToken} 即可完成绑定。`,
    ]);
}

/**
 * Extracts a human-readable connection state label from a Lark SDK `WSConnectionStatus` object or raw string.
 *
 * @param wsState - Raw WebSocket connection state object or string.
 * @returns Normalized state label string.
 */
function formatWsStateLabel(wsState: GatewayRuntimeStats['wsState']): string {
    if (typeof wsState === 'string') {
        return wsState;
    }
    if (typeof wsState === 'object' && wsState !== null && 'state' in wsState) {
        return String(wsState.state);
    }
    return 'UNKNOWN';
}

/**
 * Builds the `/gateway` operational status card summarizing WebSocket state, tenant pinning, online clients, active routes, and rejection/timeout counters.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param params - Runtime snapshot including `stats`, optional `pinnedTenantKey`, `activeBindingsCount`, and `usersCount`.
 * @returns The populated gateway status `CardBuilder` instance.
 */
export function buildGatewayStatusCard(
    createCard: () => CardBuilder,
    params: {
        stats: GatewayRuntimeStats;
        pinnedTenantKey: string | undefined;
        activeBindingsCount: number;
        usersCount: number;
    },
): CardBuilder {
    const { stats, pinnedTenantKey, activeBindingsCount, usersCount } = params;
    const wsStateLabel = formatWsStateLabel(stats.wsState);
    const normalizedWsState = wsStateLabel.toLowerCase();
    const wsTagColor =
        normalizedWsState === 'connected'
            ? 'green'
            : normalizedWsState.includes('disconnect') || normalizedWsState === 'closed'
              ? 'red'
              : normalizedWsState.includes('connect')
                ? 'orange'
                : 'blue';
    const connLines =
        stats.connections.length > 0
            ? stats.connections.map(
                  (c) =>
                      `- ${c.email}（${c.clientId}）：路由群=${c.claimedChatIds.join(', ') || '无'}`,
              )
            : ['- 当前无在线客户端连接'];

    return createCard()
        .setTitle('BugRCA 网关运行状态', 'wathet')
        .setIcon('setting_outlined', 'wathet')
        .setWidthMode('fill')
        .addHeaderTag(wsStateLabel, wsTagColor)
        .addKpiRow([
            { label: '在线用户', value: stats.uniqueOnlineUsers },
            { label: '在线连接', value: stats.onlineConnections },
            { label: '活跃群路由', value: stats.activeGroupRoutes },
            { label: '有效群绑定', value: activeBindingsCount },
            { label: '内部账号', value: usersCount },
        ])
        .addMarkdown(
            [
                `- 企业租户约束：${pinnedTenantKey ?? '未锁定（待超管首条事件或配置指定）'}`,
                stats.onlineUserEmails.length > 0
                    ? `- 在线账号：${stats.onlineUserEmails.join(', ')}`
                    : '- 在线账号：无',
                `- 统计指标：鉴权/冲突拒绝=${stats.rejectedCount}，卡片回调超时=${stats.timeoutCount}`,
                '',
                '### 在线连接明细',
                ...connLines,
            ].join('\n'),
        );
}

/**
 * Builds the super-admin `/user` and `/gateway` command reference card, optionally prepending a usage or error notice.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param notice - Optional warning or usage hint rendered at the top of the card; changes header color to `'orange'` when provided.
 * @returns The populated admin help `CardBuilder` instance.
 */
export function buildAdminUserHelpCard(
    createCard: () => CardBuilder,
    notice?: string,
): CardBuilder {
    const headerColor = notice ? 'orange' : 'wathet';
    const card = createCard()
        .setTitle('超级管理员指令参考', headerColor)
        .setIcon(notice ? 'warning_outlined' : 'info_outlined', headerColor)
        .setWidthMode('default')
        .addHeaderTag('超级管理员', 'purple');

    if (notice) {
        card.addMarkdown(notice).addDivider();
    }

    return card
        .addMarkdown(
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
}

/**
 * Builds the group information card shown to authorized members of a bound group in response to `@bot id`.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param binding - Active `GroupBindingRecord` for the current group.
 * @param role - Caller's `GroupRole` in the bound group.
 * @returns The populated group info `CardBuilder` instance.
 */
export function buildBoundGroupInfoCard(
    createCard: () => CardBuilder,
    binding: GroupBindingRecord,
    role: GroupRole,
): CardBuilder {
    return buildNoticeCard(createCard, '当前项目群信息', 'blue', [
        `- Chat ID：${binding.chatId}`,
        `- 绑定账号：${binding.email}`,
        `- 项目管理员 OpenID：${binding.ownerOpenId}`,
        `- 你的当前角色：${role}`,
    ]);
}

/**
 * Builds the confirmation card sent after a claim token is successfully redeemed to bind a project group.
 *
 * @param createCard - Factory returning a fresh `CardBuilder` instance.
 * @param binding - Newly created `GroupBindingRecord` for the group.
 * @param remainingUses - Number of remaining redemptions left on the redeemed claim token.
 * @returns The populated claim success `CardBuilder` instance.
 */
export function buildGroupClaimSuccessCard(
    createCard: () => CardBuilder,
    binding: GroupBindingRecord,
    remainingUses: number,
): CardBuilder {
    return buildNoticeCard(createCard, '项目群绑定成功', 'green', [
        `- 群 Chat ID：${binding.chatId}`,
        `- 绑定网关账号：${binding.email}`,
        `- 群项目管理员（Owner）：${binding.ownerOpenId}`,
        `- 该口令剩余可用次数：${remainingUses}`,
        '',
        '后续可发送 @机器人 help 查看群内可用指令，或通过 @机器人 member add @同事 授权内部协作者。',
    ]);
}
