import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import WebSocket from 'ws';
import {
    createBugRcaApp,
    type BugRcaAppZenTao,
} from '@bugrca/client';
import { createReadOnlyExecutePermissionHandler } from '@bugrca/client';
import { ConfigError } from '@bugrca/client';
import {
    GatewayClient,
    type GatewayFeishuClient,
    GatewayServer,
    type ResolvedGatewayConfig,
    loadGatewayConfig,
    resolveGatewayConfigPath,
    validateGatewayConfig,
} from '@bugrca/gateway';
import {
    type BotAddedEvent,
    type BotAddedHandler,
    CardBuilder,
    type CardActionEvent,
    type CardActionHandler,
    type FeishuCardV2Payload,
    type MessageEvent,
    type MessageHandler,
    type ReceiverTarget,
} from '@bugrca/shared';
import { type SessionAgentClient } from '@bugrca/client';
import { execGit } from '@bugrca/client';
import { toBugId } from '@bugrca/client';

const BOT_OPEN_ID = 'ou_gateway_bot';

class FakeGatewayFeishuClient implements GatewayFeishuClient {
    private readonly messageHandlers = new Set<MessageHandler>();
    private readonly cardActionHandlers = new Set<CardActionHandler>();
    private readonly botAddedHandlers = new Set<BotAddedHandler>();
    private seq = 0;
    readonly uploadedImages: Buffer[] = [];

    async uploadImage(imageBuffer: Buffer): Promise<{ imageKey: string }> {
        this.uploadedImages.push(imageBuffer);
        return { imageKey: `img_v3_mock_${this.uploadedImages.length}` };
    }

    public started = false;
    public stopped = false;
    public readonly sentCards: Array<{
        messageId: string;
        kind: 'reply' | 'send';
        target: string;
        chatId?: string;
        payload: FeishuCardV2Payload;
    }> = [];
    public readonly patchedCards: Array<{
        messageId: string;
        payload: FeishuCardV2Payload;
    }> = [];
    public readonly leftGroups: string[] = [];
    public readonly emailDirectory = new Map<string, string>();

    createCard(): CardBuilder {
        return new CardBuilder();
    }

    onMessage(handler: MessageHandler): () => void {
        this.messageHandlers.add(handler);
        return () => this.messageHandlers.delete(handler);
    }

    onCardAction(handler: CardActionHandler): () => void {
        this.cardActionHandlers.add(handler);
        return () => this.cardActionHandlers.delete(handler);
    }

    onBotAdded(handler: BotAddedHandler): () => void {
        this.botAddedHandlers.add(handler);
        return () => this.botAddedHandlers.delete(handler);
    }

    async resolveBotInfo() {
        return { openId: BOT_OPEN_ID, appName: 'BugRCA Bot' };
    }

    async leaveGroup(chatId: string): Promise<void> {
        this.leftGroups.push(chatId);
    }

    async lookupUserIdsByEmails(emails: readonly string[]) {
        return emails.map((email) => {
            const openId = this.emailDirectory.get(email.toLowerCase());
            return {
                email,
                ...(openId !== undefined && { openId }),
            };
        });
    }

    async replyCard(
        messageId: string,
        card: CardBuilder | Record<string, unknown> | string,
    ) {
        const assigned = `om_gw_${++this.seq}`;
        const payload = (card instanceof CardBuilder ? card.build() : card) as FeishuCardV2Payload;
        this.sentCards.push({
            messageId: assigned,
            kind: 'reply',
            target: messageId,
            payload,
        });
        return { messageId: assigned };
    }

    async sendCard(
        target: ReceiverTarget | undefined,
        card: CardBuilder | Record<string, unknown> | string,
    ) {
        const assigned = `om_gw_${++this.seq}`;
        const payload = (card instanceof CardBuilder ? card.build() : card) as FeishuCardV2Payload;
        const chatId = target?.type === 'chat_id' ? target.id : `oc_dm_${target?.id ?? 'unknown'}`;
        this.sentCards.push({
            messageId: assigned,
            kind: 'send',
            target: target ? `${target.type}:${target.id}` : 'default',
            chatId,
            payload,
        });
        return { messageId: assigned, chatId };
    }

    async patchCard(
        messageId: string,
        card: CardBuilder | Record<string, unknown> | string,
    ): Promise<void> {
        const payload = (card instanceof CardBuilder ? card.build() : card) as FeishuCardV2Payload;
        this.patchedCards.push({ messageId, payload });
    }

    async start(): Promise<void> {
        this.started = true;
    }

    async stop(): Promise<void> {
        this.stopped = true;
    }

    getConnectionStatus(): string {
        return this.started && !this.stopped ? 'CONNECTED' : 'DISCONNECTED';
    }

    async emitMessage(event: MessageEvent): Promise<void> {
        for (const h of this.messageHandlers) {
            await h(event);
        }
    }

    async emitCardAction(event: CardActionEvent): Promise<Record<string, unknown> | undefined> {
        for (const h of this.cardActionHandlers) {
            const resp = await h(event);
            if (resp) {
                return resp;
            }
        }
        return undefined;
    }

    async emitBotAdded(event: BotAddedEvent): Promise<void> {
        for (const h of this.botAddedHandlers) {
            await h(event);
        }
    }

    repliesFor(target: string) {
        return this.sentCards.filter((c) => c.target === target);
    }
}

function makeGatewayConfig(
    overrides: Partial<ResolvedGatewayConfig['server']> = {},
    feishuOverrides: Partial<ResolvedGatewayConfig['feishu']> = {},
    extra: Partial<Pick<ResolvedGatewayConfig, 'seedUsers'>> = {},
): ResolvedGatewayConfig {
    return validateGatewayConfig({
        server: {
            host: '127.0.0.1',
            port: 0,
            path: '/ws',
            publicUrl: 'wss://gw.example.com/ws',
            authTimeoutMs: 2_000,
            heartbeatTimeoutMs: 60_000,
            cardActionTimeoutMs: 2_500,
            claimTtlMs: 3600_000,
            ...overrides,
        },
        feishu: {
            appId: 'cli_gw_app',
            appSecret: 'gw_secret',
            adminOpenIds: ['ou_admin_1', 'ou_admin_2'],
            adminUserIds: ['u_admin_1'],
            ...feishuOverrides,
        },
        storage: {
            dbPath: ':memory:',
        },
        ...extra,
    });
}

function cardText(payload: FeishuCardV2Payload): string {
    return `${payload.header?.title.content ?? ''}\n${JSON.stringify(payload.body.elements)}`;
}

function extractButtons(payload: FeishuCardV2Payload): Array<{ text: string; value?: Record<string, unknown> }> {
    const out: Array<{ text: string; value?: Record<string, unknown> }> = [];
    const visit = (el: Record<string, unknown>): void => {
        if (el['tag'] === 'button') {
            const text = (el['text'] as { content?: string } | undefined)?.content ?? '';
            const behaviors = Array.isArray(el['behaviors'])
                ? (el['behaviors'] as Array<{ type?: string; value?: Record<string, unknown> }>)
                : [];
            const cb = behaviors.find((b) => b.type === 'callback');
            out.push({ text, ...(cb?.value && { value: cb.value }) });
            return;
        }
        if (el['tag'] === 'column_set' && Array.isArray(el['columns'])) {
            for (const col of el['columns'] as Array<{ elements?: Array<Record<string, unknown>> }>) {
                for (const nested of col.elements ?? []) {
                    visit(nested);
                }
            }
        }
    };
    for (const el of payload.body.elements) {
        visit(el as Record<string, unknown>);
    }
    return out;
}

test('loadGatewayConfig and validateGatewayConfig load .ts gateway configs and reject invalid settings', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-gw-cfg-'));
    const prevEnv = process.env['BUGRCA_GATEWAY_CONFIG'];
    try {
        delete process.env['BUGRCA_GATEWAY_CONFIG'];
        assert.equal(
            resolveGatewayConfigPath(undefined, tmpRoot),
            path.join(tmpRoot, 'bugrca.gateway.config.ts'),
        );
        await assert.rejects(
            () => loadGatewayConfig({ cwd: tmpRoot }),
            (err: unknown) => err instanceof ConfigError && err.message.includes('bugrca.gateway.config.example.ts'),
        );

        const cfgPath = path.join(tmpRoot, 'gw.config.ts');
        const gwImportUrl = path.resolve('packages/gateway/src/index.ts');
        await writeFile(
            cfgPath,
            `import { defineGatewayConfig } from ${JSON.stringify(gwImportUrl)};
export default defineGatewayConfig({
    server: {
        host: '127.0.0.1',
        port: 9001,
        path: '/ws',
        publicUrl: 'wss://proxy.example.com/ws',
        cardActionTimeoutMs: 2500,
    },
    feishu: {
        appId: 'cli_test',
        appSecret: 'sec_test',
        adminOpenIds: [' ou_super '],
        adminEmails: [' Lead@Company.COM ', 'lead@company.com'],
        allowedEmailDomains: [' @Company.COM ', 'SUB.Company.com'],
        allowedTenantKey: ' tenant_corp_1 ',
    },
    storage: {
        dbPath: './gw.sqlite',
    },
    seedUsers: [{ email: 'Seed@Sub.Company.com', password: 'pw1', role: 'admin' }],
});`,
            'utf8',
        );
        const loaded = await loadGatewayConfig({ configPath: cfgPath });
        assert.equal(loaded.server.port, 9001);
        assert.equal(loaded.server.publicUrl, 'wss://proxy.example.com/ws');
        assert.deepEqual(loaded.feishu.adminOpenIds, ['ou_super']);
        assert.deepEqual(loaded.feishu.adminEmails, ['lead@company.com']);
        assert.deepEqual(loaded.feishu.allowedEmailDomains, ['company.com', 'sub.company.com']);
        assert.equal(loaded.feishu.allowedTenantKey, 'tenant_corp_1');
        assert.equal(loaded.storage.dbPath, path.join(tmpRoot, 'gw.sqlite'));
        assert.equal(loaded.seedUsers[0]?.email, 'seed@sub.company.com');

        assert.throws(
            () => validateGatewayConfig({ feishu: { appSecret: 'only' } }),
            (err: unknown) => err instanceof ConfigError && /appId/.test(err.message),
        );
        assert.throws(
            () =>
                validateGatewayConfig({
                    feishu: {
                        appId: 'cli_test',
                        appSecret: 'sec_test',
                        adminEmails: ['not-an-email'],
                    },
                }),
            (err: unknown) => err instanceof ConfigError && /adminEmails/.test(err.message),
        );
        assert.throws(
            () =>
                validateGatewayConfig({
                    feishu: {
                        appId: 'cli_test',
                        appSecret: 'sec_test',
                        allowedEmailDomains: ['company.com'],
                        adminEmails: ['admin@external.org'],
                    },
                }),
            (err: unknown) => err instanceof ConfigError && /allowedEmailDomains/.test(err.message),
        );
        assert.throws(
            () =>
                validateGatewayConfig({
                    feishu: {
                        appId: 'cli_test',
                        appSecret: 'sec_test',
                        allowedEmailDomains: ['company.com'],
                    },
                    seedUsers: [{ email: 'outsider@gmail.com', password: 'pw' }],
                }),
            (err: unknown) => err instanceof ConfigError && /seedUsers/.test(err.message),
        );
    } finally {
        if (prevEnv === undefined) {
            delete process.env['BUGRCA_GATEWAY_CONFIG'];
        } else {
            process.env['BUGRCA_GATEWAY_CONFIG'] = prevEnv;
        }
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('GatewayFeishuControl enforces enterprise-internal startup resolution, direct /user provisioning, /password, group control, and tenant isolation', async () => {
    const feishu = new FakeGatewayFeishuClient();
    feishu.emailDirectory.set('lead@company.com', 'ou_lead');
    feishu.emailDirectory.set('seed.dev@company.com', 'ou_seed_dev');

    const server = new GatewayServer({
        config: makeGatewayConfig(
            {},
            {
                adminOpenIds: ['ou_admin_1'],
                adminUserIds: ['u_admin_1'],
                adminEmails: ['lead@company.com'],
                allowedEmailDomains: ['company.com'],
                allowedTenantKey: 'tenant_corp',
            },
            {
                seedUsers: [{ email: 'seed.dev@company.com', password: 'SeedPassword#1' }],
            },
        ),
        feishuClient: feishu,
    });
    await server.start();

    try {
        // Seed user linked to enterprise open_id during start()
        assert.equal(server.store.getUserByEmail('seed.dev@company.com')?.feishuOpenId, 'ou_seed_dev');

        // 1. Unregistered internal p2p receives static denial (no /register template, no admin review card)
        for (const [id, text] of [
            ['m_unreg_1', '我想接入 BugRCA'],
            ['m_unreg_reg', '/register outsider@company.com Need Repo'],
            ['m_unreg_apply', '/apply-claim Want token'],
            ['m_unreg_user', '/user list'],
        ] as const) {
            await feishu.emitMessage({
                messageId: id,
                chatId: 'oc_dm_unreg',
                chatType: 'p2p',
                tenantKey: 'tenant_corp',
                messageType: 'text',
                text,
                content: JSON.stringify({ text }),
                sender: { openId: 'ou_unreg_emp', tenantKey: 'tenant_corp' },
                raw: {},
            });
            const card = feishu.repliesFor(id)[0]!.payload;
            const body = cardText(card);
            assert.match(body, /未开通 BugRCA 访问权限/);
            assert.match(body, /联系超级管理员/);
            assert.doesNotMatch(body, /\/register|\/apply-claim/);
            assert.doesNotMatch(JSON.stringify(card), /`/);
        }
        assert.equal(feishu.repliesFor('open_id:ou_admin_1').length, 0);
        assert.equal(feishu.repliesFor('open_id:ou_lead').length, 0);

        // 2. Startup-resolved adminEmail (ou_lead) can administer gateway in p2p; validates domain & directory
        await feishu.emitMessage({
            messageId: 'm_lead_bad_domain',
            chatId: 'oc_dm_lead',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user add bob@gmail.com',
            content: '{"text":"/user add bob@gmail.com"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_lead_bad_domain')[0]!.payload), /邮箱域名不在企业允许范围内/);

        await feishu.emitMessage({
            messageId: 'm_lead_missing_dir',
            chatId: 'oc_dm_lead',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user add missing@company.com',
            content: '{"text":"/user add missing@company.com"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(
            cardText(feishu.repliesFor('m_lead_missing_dir')[0]!.payload),
            /未能在企业飞书通讯录中找到该邮箱/,
        );
        assert.equal(server.store.getUserByEmail('missing@company.com'), undefined);

        await feishu.emitMessage({
            messageId: 'm_lead_visitors',
            chatId: 'oc_dm_lead',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user visitors',
            content: '{"text":"/user visitors"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.doesNotMatch(cardText(feishu.repliesFor('m_lead_visitors')[0]!.payload), /visitors/);

        // Single-step /user add with omitted password -> auto password + directory binding + proactive DM
        feishu.emailDirectory.set('alice@company.com', 'ou_alice_1');
        await feishu.emitMessage({
            messageId: 'm_lead_add_alice',
            chatId: 'oc_dm_lead',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user add Alice@Company.com',
            content: '{"text":"/user add Alice@Company.com"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_lead_add_alice')[0]!.payload), /ou_alice_1/);
        assert.equal(server.store.getUserByEmail('alice@company.com')?.feishuOpenId, 'ou_alice_1');

        assert.equal(feishu.repliesFor('open_id:ou_alice_1').length, 1);
        const dmWelcome = feishu.repliesFor('open_id:ou_alice_1')[0]!.payload;
        const dmText = cardText(dmWelcome);
        assert.match(dmText, /wss:\/\/gw\.example\.com\/ws/);
        assert.match(dmText, /alice@company\.com/);
        assert.match(dmText, /绑定飞书 OpenID：ou_alice_1/);
        assert.doesNotMatch(JSON.stringify(dmWelcome), /`/);
        const pwMatch = /初始密码：([^\s（]+)/.exec(dmText);
        assert.ok(pwMatch?.[1], 'auto-generated initial password should appear in onboarding DM');
        const autoInitialPassword = pwMatch[1];
        assert.ok(server.store.authenticateUser('alice@company.com', autoInitialPassword));
        const initialClaimMatch = /clm_[A-Za-z0-9_-]+/.exec(dmText);
        assert.ok(initialClaimMatch);
        const claimToken1 = initialClaimMatch[0];

        // 3. Registered employee p2p self-service: /help hides super-admin docs, /password updates, /gateway rejected
        await feishu.emitMessage({
            messageId: 'm_p2p_bug',
            chatId: 'oc_dm_alice',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/help',
            content: '{"text":"/help"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        const userHelpText = cardText(feishu.repliesFor('m_p2p_bug')[0]!.payload);
        assert.match(userHelpText, /BugRCA 个人助手/);
        assert.match(userHelpText, /私聊不支持执行 Bug 分析/);
        assert.match(userHelpText, /\/password 新密码/);
        assert.doesNotMatch(userHelpText, /\/user add|\/gateway|超级管理员 · 员工/);

        // Unprovisioned super-admin p2p /help guides self-provisioning via `/user add` plus admin commands
        await feishu.emitMessage({
            messageId: 'm_adm_help',
            chatId: 'oc_dm_lead',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/help',
            content: '{"text":"/help"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_corp' },
            raw: {},
        });
        const adminHelpText = cardText(feishu.repliesFor('m_adm_help')[0]!.payload);
        assert.match(adminHelpText, /BugRCA 网关助手/);
        assert.match(adminHelpText, /开通本人账号\*\*：.*\/user add/);
        assert.match(adminHelpText, /\/user add 企业邮箱/);
        assert.match(adminHelpText, /\/gateway/);

        // Once provisioned (e.g. via seedUsers / `/user add`), super-admin /help shows `/password 新密码` + admin docs
        await feishu.emitMessage({
            messageId: 'm_lead_self_add',
            chatId: 'oc_dm_lead',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user add lead@company.com',
            content: '{"text":"/user add lead@company.com"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_corp' },
            raw: {},
        });
        await feishu.emitMessage({
            messageId: 'm_adm_help_2',
            chatId: 'oc_dm_lead',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/help',
            content: '{"text":"/help"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_corp' },
            raw: {},
        });
        const adminHelpText2 = cardText(feishu.repliesFor('m_adm_help_2')[0]!.payload);
        assert.match(adminHelpText2, /\/password 新密码/);
        assert.match(adminHelpText2, /\/gateway/);

        await feishu.emitMessage({
            messageId: 'm_p2p_pw',
            chatId: 'oc_dm_alice',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/password UpdatedPass#99',
            content: '{"text":"/password UpdatedPass#99"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_p2p_pw')[0]!.payload), /网关密码已更新/);
        assert.ok(server.store.authenticateUser('alice@company.com', 'UpdatedPass#99'));
        assert.equal(server.store.authenticateUser('alice@company.com', autoInitialPassword), undefined);

        await feishu.emitMessage({
            messageId: 'm_p2p_gw_deny',
            chatId: 'oc_dm_alice',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/gateway',
            content: '{"text":"/gateway"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        const gwDenyText = cardText(feishu.repliesFor('m_p2p_gw_deny')[0]!.payload);
        assert.match(gwDenyText, /无操作权限/);
        assert.doesNotMatch(gwDenyText, /\/user|\/gateway/);

        // 4. BotAddedEvent isolation: external=true, cross-tenant, and unauthorized operator all auto-leave
        await feishu.emitBotAdded({
            chatId: 'oc_ext_group',
            external: true,
            tenantKey: 'tenant_corp',
            operatorTenantKey: 'tenant_corp',
            operator: { openId: 'ou_admin_1' },
            raw: {},
        });
        await feishu.emitBotAdded({
            chatId: 'oc_cross_tenant_group',
            external: false,
            tenantKey: 'tenant_other',
            operatorTenantKey: 'tenant_corp',
            operator: { openId: 'ou_lead' },
            raw: {},
        });
        await feishu.emitBotAdded({
            chatId: 'oc_cross_op_group',
            external: false,
            tenantKey: 'tenant_corp',
            operatorTenantKey: 'tenant_other',
            operator: { openId: 'ou_lead' },
            raw: {},
        });
        await feishu.emitBotAdded({
            chatId: 'oc_rogue_internal',
            external: false,
            tenantKey: 'tenant_corp',
            operatorTenantKey: 'tenant_corp',
            operator: { openId: 'ou_unreg_emp' },
            raw: {},
        });
        assert.deepEqual(feishu.leftGroups, [
            'oc_ext_group',
            'oc_cross_tenant_group',
            'oc_cross_op_group',
            'oc_rogue_internal',
        ]);

        // Authorized internal operator stays in group and gets claim prompt
        await feishu.emitBotAdded({
            chatId: 'oc_team_a',
            external: false,
            tenantKey: 'tenant_corp',
            operatorTenantKey: 'tenant_corp',
            operator: { openId: 'ou_alice_1' },
            raw: {},
        });
        assert.equal(feishu.leftGroups.length, 4);
        assert.match(cardText(feishu.repliesFor('chat_id:oc_team_a')[0]!.payload), /@机器人 claim 口令/);

        // 5. Group `@bot id`, `@bot claim`, cross-tenant rejection, and `@bot member add` isolation
        await feishu.emitMessage({
            messageId: 'm_grp_id',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID, name: 'BugRCA' }],
            text: '@_user_1 id',
            content: '{"text":"@_user_1 id"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_grp_id')[0]!.payload), /oc_team_a/);

        await feishu.emitMessage({
            messageId: 'm_grp_claim',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID, name: 'BugRCA' }],
            text: `@_user_1 claim ${claimToken1}`,
            content: `{"text":"@_user_1 claim ${claimToken1}"}`,
            sender: { openId: 'ou_alice_1', userId: 'u_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_grp_claim')[0]!.payload), /项目群绑定成功/);

        // Cross-tenant MessageEvent (p2p and group) and CardActionEvent rejected even for known IDs
        await feishu.emitMessage({
            messageId: 'm_cross_p2p',
            chatId: 'oc_dm_cross',
            chatType: 'p2p',
            tenantKey: 'tenant_other',
            messageType: 'text',
            text: '/user list',
            content: '{"text":"/user list"}',
            sender: { openId: 'ou_lead', tenantKey: 'tenant_other' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_cross_p2p')[0]!.payload), /仅限企业内部用户使用/);

        await feishu.emitMessage({
            messageId: 'm_cross_grp',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: '@_user_1 status',
            content: '{"text":"@_user_1 status"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_other' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_cross_grp')[0]!.payload), /非本企业内部成员/);

        const crossCardResp = await feishu.emitCardAction({
            openId: 'ou_alice_1',
            chatId: 'oc_team_a',
            tenantKey: 'tenant_other',
            messageId: 'card_1',
            actionTag: 'button',
            actionValue: { action: 'reanalyze' },
            raw: {},
        });
        assert.match(String((crossCardResp?.['toast'] as { content?: string })?.content), /非本企业内部成员/);

        // Owner tries adding external-tenant @Dave -> rejected; disallowed email domain -> rejected
        await feishu.emitMessage({
            messageId: 'm_grp_mem_ext_mention',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [
                { key: '@_user_1', openId: BOT_OPEN_ID, name: 'BugRCA' },
                { key: '@_user_2', openId: 'ou_ext_dave', name: 'Dave', tenantKey: 'tenant_other' },
            ],
            text: '@_user_1 member add @_user_2',
            content: '{"text":"@_user_1 member add @_user_2"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_grp_mem_ext_mention')[0]!.payload), /拒绝外部租户成员/);

        await feishu.emitMessage({
            messageId: 'm_grp_mem_bad_email',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID, name: 'BugRCA' }],
            text: '@_user_1 member add guest@gmail.com',
            content: '{"text":"@_user_1 member add guest@gmail.com"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_grp_mem_bad_email')[0]!.payload), /拒绝非企业域名邮箱/);

        // Owner adds internal collaborator @Bob via mention
        await feishu.emitMessage({
            messageId: 'm_grp_mem_add',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [
                { key: '@_user_1', openId: BOT_OPEN_ID, name: 'BugRCA' },
                { key: '@_user_2', openId: 'ou_collab_bob', name: 'Bob', tenantKey: 'tenant_corp' },
            ],
            text: '@_user_1 member add @_user_2',
            content: '{"text":"@_user_1 member add @_user_2"}',
            sender: { openId: 'ou_alice_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_grp_mem_add')[0]!.payload), /已添加协作者：Bob/);

        // Collaborator cannot execute member list; unadded member denied status
        await feishu.emitMessage({
            messageId: 'm_grp_mem_deny',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: '@_user_1 member list',
            content: '{"text":"@_user_1 member list"}',
            sender: { openId: 'ou_collab_bob', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_grp_mem_deny')[0]!.payload), /权限不足/);

        await feishu.emitMessage({
            messageId: 'm_grp_outsider',
            chatId: 'oc_team_a',
            chatType: 'group',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: '@_user_1 status',
            content: '{"text":"@_user_1 status"}',
            sender: { openId: 'ou_unreg_emp', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_grp_outsider')[0]!.payload), /无操作权限/);

        // 6. Super-admin `/user` and `/gw` commands (list, explicit password add, claim with directory backfill, reset/disable/enable/unbind)
        await feishu.emitMessage({
            messageId: 'm_adm_list',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user list',
            content: '{"text":"/user list"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_adm_list')[0]!.payload), /alice@company\.com/);
        assert.doesNotMatch(cardText(feishu.repliesFor('m_adm_list')[0]!.payload), /UpdatedPass|scrypt/);

        feishu.emailDirectory.set('internal@company.com', 'ou_internal');
        await feishu.emitMessage({
            messageId: 'm_adm_add',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user add internal@company.com InitPass#1',
            content: '{"text":"/user add internal@company.com InitPass#1"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_adm_add')[0]!.payload), /ou_internal/);
        assert.ok(server.store.authenticateUser('internal@company.com', 'InitPass#1'));
        assert.equal(feishu.repliesFor('open_id:ou_internal').length, 1);

        // Unlinked account gets feishuOpenId backfilled on `/user claim`
        server.store.createUser({ email: 'late@company.com', password: 'LatePass#1' });
        feishu.emailDirectory.set('late@company.com', 'ou_late');
        await feishu.emitMessage({
            messageId: 'm_adm_claim_backfill',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user claim late@company.com 30',
            content: '{"text":"/user claim late@company.com 30"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_adm_claim_backfill')[0]!.payload), /已签发 Claim 口令/);
        assert.equal(server.store.getUserByEmail('late@company.com')?.feishuOpenId, 'ou_late');
        assert.equal(feishu.repliesFor('open_id:ou_late').length, 1);
        assert.match(
            cardText(feishu.repliesFor('open_id:ou_late')[0]!.payload),
            /绑定飞书 OpenID：ou_late/,
        );

        await feishu.emitMessage({
            messageId: 'm_adm_gw',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/gw',
            content: '{"text":"/gw"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        const gwPayload = feishu.repliesFor('m_adm_gw')[0]!.payload;
        assert.equal(gwPayload.config?.width_mode, 'fill');
        assert.equal(gwPayload.header?.template, 'wathet');
        assert.equal(gwPayload.header?.text_tag_list?.[0]?.text.content, 'CONNECTED');
        const gwCard = cardText(gwPayload);
        assert.match(gwCard, /在线用户/);
        assert.match(gwCard, /有效群绑定/);
        assert.match(gwCard, /tenant_corp/);

        await feishu.emitMessage({
            messageId: 'm_adm_reset',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user reset internal@company.com ResetPass#2',
            content: '{"text":"/user reset internal@company.com ResetPass#2"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.ok(server.store.authenticateUser('internal@company.com', 'ResetPass#2'));

        await feishu.emitMessage({
            messageId: 'm_adm_disable',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user disable internal@company.com',
            content: '{"text":"/user disable internal@company.com"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.equal(server.store.authenticateUser('internal@company.com', 'ResetPass#2'), undefined);

        await feishu.emitMessage({
            messageId: 'm_adm_enable',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user enable internal@company.com',
            content: '{"text":"/user enable internal@company.com"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.ok(server.store.authenticateUser('internal@company.com', 'ResetPass#2'));

        await feishu.emitMessage({
            messageId: 'm_adm_unbind',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            tenantKey: 'tenant_corp',
            messageType: 'text',
            text: '/user unbind oc_team_a',
            content: '{"text":"/user unbind oc_team_a"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_corp' },
            raw: {},
        });
        assert.equal(server.store.getGroupBinding('oc_team_a'), undefined);
    } finally {
        await server.stop();
    }
});

test('GatewayControl latches runtime tenant key from first verified super-admin event when allowedTenantKey is omitted', async () => {
    const feishu = new FakeGatewayFeishuClient();
    const server = new GatewayServer({
        config: makeGatewayConfig({}, { adminOpenIds: ['ou_admin_1'] }),
        feishuClient: feishu,
    });
    await server.start();

    try {
        await feishu.emitMessage({
            messageId: 'm_latch',
            chatId: 'oc_dm_adm',
            chatType: 'p2p',
            tenantKey: 'tenant_pinned',
            messageType: 'text',
            text: '/gw',
            content: '{"text":"/gw"}',
            sender: { openId: 'ou_admin_1', tenantKey: 'tenant_pinned' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_latch')[0]!.payload), /tenant_pinned/);

        await feishu.emitBotAdded({
            chatId: 'oc_foreign_after_latch',
            external: false,
            tenantKey: 'tenant_evil',
            operatorTenantKey: 'tenant_pinned',
            operator: { openId: 'ou_admin_1' },
            raw: {},
        });
        assert.deepEqual(feishu.leftGroups, ['oc_foreign_after_latch']);
    } finally {
        await server.stop();
    }
});

test('GatewayServer enforces WS auth errors, route exclusivity, heartbeat eviction, outbound target ACL, and 2.5s card timeout', async () => {
    const feishu = new FakeGatewayFeishuClient();
    const server = new GatewayServer({
        config: makeGatewayConfig({
            heartbeatTimeoutMs: 120,
            cardActionTimeoutMs: 100,
        }),
        feishuClient: feishu,
    });
    await server.start();
    const wsUrl = server.getWsUrl();

    try {
        server.store.createUser({
            email: 'alice@company.com',
            password: 'secret',
            feishuOpenId: 'ou_alice',
        });
        server.store.createUser({
            email: 'bob@company.com',
            password: 'secret',
            feishuOpenId: 'ou_bob',
        });
        const tokA = server.store.createClaimToken({
            email: 'alice@company.com',
            ttlMs: 3600_000,
            createdBy: 'ou_admin_1',
        });
        server.store.redeemClaimToken({
            token: tokA.token,
            chatId: 'oc_group_a',
            openId: 'ou_alice',
        });

        // 1. Wrong password -> UNAUTHORIZED (401)
        const badPassClient = new GatewayClient({
            gatewayUrl: wsUrl,
            email: 'alice@company.com',
            password: 'wrong',
            claimedChatIds: ['oc_group_a'],
            reconnectDelayMs: 10_000,
        });
        await assert.rejects(() => badPassClient.start(), /Invalid gateway email\/password/);
        await badPassClient.stop();

        // 2. Claiming unowned group -> FORBIDDEN (403)
        const forbiddenClient = new GatewayClient({
            gatewayUrl: wsUrl,
            email: 'bob@company.com',
            password: 'secret',
            claimedChatIds: ['oc_group_a'],
            reconnectDelayMs: 10_000,
        });
        await assert.rejects(() => forbiddenClient.start(), /not bound as owner/);
        await forbiddenClient.stop();

        // 3. Valid client connects & receives botOpenId
        const aliceClient = new GatewayClient({
            gatewayUrl: wsUrl,
            email: 'alice@company.com',
            password: 'secret',
            claimedChatIds: ['oc_group_a'],
            heartbeatIntervalMs: 50,
            heartbeatTimeoutMs: 500,
        });
        await aliceClient.start();
        assert.equal(aliceClient.getBotOpenId(), BOT_OPEN_ID);

        // Duplicate client for SAME group rejected with ROUTE_CONFLICT (409)
        const conflictClient = new GatewayClient({
            gatewayUrl: wsUrl,
            email: 'alice@company.com',
            password: 'secret',
            claimedChatIds: ['oc_group_a'],
            reconnectDelayMs: 10_000,
        });
        await assert.rejects(() => conflictClient.start(), /already served/);
        await conflictClient.stop();

        // 4. Outbound target authorization: cannot DM user_id or send to unbound group; claimed chat succeeds
        await assert.rejects(
            () => aliceClient.sendCard({ type: 'open_id', id: 'ou_alice' }, new CardBuilder().setTitle('DM')),
            /Forbidden outbound target/,
        );
        await assert.rejects(
            () => aliceClient.sendCard({ type: 'chat_id', id: 'oc_unbound' }, new CardBuilder().setTitle('Other')),
            /Forbidden outbound target/,
        );
        const okSent = await aliceClient.sendCard(
            { type: 'chat_id', id: 'oc_group_a' },
            new CardBuilder().setTitle('OK Group Push'),
        );
        assert.ok(okSent.messageId);
        assert.equal(server.store.findOutboundMessage(okSent.messageId)?.source, 'client');

        // 5. Slow card action handler triggers gateway cardActionTimeoutMs (100ms) cleanly and increments timeoutCount
        aliceClient.onCardAction(async () => {
            await new Promise((resolve) => setTimeout(resolve, 250));
            return { toast: { type: 'success', content: 'too late' } };
        });
        const timeoutCardResp = await feishu.emitCardAction({
            chatId: 'oc_group_a',
            openId: 'ou_alice',
            messageId: okSent.messageId,
            actionTag: 'button',
            actionValue: { kind: 'bugrca_continue', bugId: 100 },
            raw: {},
        });
        assert.match(String((timeoutCardResp?.['toast'] as { content?: string })?.content), /超时/);
        assert.equal(server.getRuntimeStats().timeoutCount, 1);
        assert.equal(server.getRuntimeStats().rejectedCount, 3);

        await aliceClient.stop();

        // 6. Silent raw WS client that never sends ping gets evicted by heartbeat reaper -> route freed
        const silentWs = new WebSocket(wsUrl);
        await new Promise<void>((resolve, reject) => {
            silentWs.once('open', () => {
                silentWs.send(
                    JSON.stringify({
                        type: 'auth',
                        email: 'alice@company.com',
                        password: 'secret',
                        claimedChatIds: ['oc_group_a'],
                    }),
                );
            });
            silentWs.on('message', (buf) => {
                const parsed = JSON.parse(buf.toString('utf8')) as { type?: string };
                if (parsed.type === 'auth_ok') {
                    resolve();
                }
            });
            silentWs.once('error', reject);
        });
        assert.equal(server.getRuntimeStats().activeGroupRoutes, 1);
        await new Promise((resolve) => setTimeout(resolve, 250));
        assert.equal(server.getRuntimeStats().activeGroupRoutes, 0);

        // 7. Disconnecting/offline client triggers offline card notice on inbound @bot message
        await feishu.emitMessage({
            messageId: 'm_offline_grp',
            chatId: 'oc_group_a',
            chatType: 'group',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: '@_user_1 status',
            content: '{"text":"@_user_1 status"}',
            sender: { openId: 'ou_alice' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_offline_grp')[0]!.payload), /客户端当前离线/);
    } finally {
        await server.stop();
    }
});

test('E2E: two same-account local BugRCA clients share one gateway across oc_proj_a and oc_proj_b without cross-talk', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-e2e-multi-'));
    const feishu = new FakeGatewayFeishuClient();
    const server = new GatewayServer({
        config: makeGatewayConfig({
            cardActionTimeoutMs: 2_500,
        }),
        feishuClient: feishu,
    });
    await server.start();

    async function setupLocalRepo(name: string): Promise<string> {
        const repoDir = path.join(tmpRoot, name, 'repo');
        await mkdir(repoDir, { recursive: true });
        await execGit(['init', '-b', 'main'], { cwd: repoDir });
        await execGit(['config', 'user.name', 'Test'], { cwd: repoDir });
        await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), `${name}\n`, 'utf8');
        await execGit(['add', 'README.md'], { cwd: repoDir });
        await execGit(['commit', '-m', 'init'], { cwd: repoDir });
        return repoDir;
    }

    const promptsSeenA: Array<{ bugId: number; prompt: string }> = [];
    const promptsSeenB: Array<{ bugId: number; prompt: string }> = [];

    function makeMockAgent(repoName: 'A' | 'B' | 'C'): () => SessionAgentClient {
        const logList = repoName === 'A' ? promptsSeenA : promptsSeenB;
        return (_cwd?: string, agentCfg?: { onPermissionRequest?: (ctx: { sessionId: string; toolCallId: string; kind?: string; title?: string; rawInput?: unknown; options: Array<{ optionId: string; name: string; kind: 'allow_once' | 'reject_once' }>; rawRequest: unknown }) => Promise<'allow_once' | 'allow_always' | 'reject_once' | 'cancel'> }) => ({
            connect: async () => ({
                protocolVersion: PROTOCOL_VERSION,
                agentInfo: { name: `agent-${repoName}`, version: '1.0.0' },
                agentCapabilities: { loadSession: true },
            }),
            getCapabilities: () => ({ loadSession: true }),
            newSession: async () => ({
                sessionId: `ses-${repoName}`,
                prompt: async () => {
                    if (repoName === 'A' && agentCfg?.onPermissionRequest) {
                        const decision = await agentCfg.onPermissionRequest({
                            sessionId: 'ses-A',
                            toolCallId: 'tc-e2e-loop',
                            kind: 'execute',
                            title: 'Run shell loop',
                            rawInput: { command: 'for f in *.log; do echo "$f"; done' },
                            options: [
                                { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
                                { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
                            ],
                            rawRequest: { sessionId: 'ses-A', toolCall: { toolCallId: 'tc-e2e-loop' }, options: [] },
                        });
                        if (decision !== 'allow_once' && decision !== 'allow_always') {
                            throw new Error(`Unexpected permission decision: ${decision}`);
                        }
                    }
                    return {
                        sessionId: `ses-${repoName}`,
                        stopReason: 'end_turn',
                        text: `## 结论摘要\nRepo ${repoName} 根因分析完成`,
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'end_turn' },
                    };
                },
            }),
            loadSession: async ({ sessionId }) => ({
                sessionId,
                prompt: async (input) => {
                    logList.push({ bugId: repoName === 'A' ? 101 : 202, prompt: String(input) });
                    return {
                        sessionId,
                        stopReason: 'end_turn',
                        text: `Repo ${repoName} 追问答复`,
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'end_turn' },
                    };
                },
            }),
            close: async () => undefined,
        });
    }

    function makeZenTao(repoTag: string, productId: number): BugRcaAppZenTao {
        return {
            login: async () => undefined,
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `${repoTag} Bug ${bugId}`,
                    status: 'active',
                    product: productId,
                    steps: 'Steps',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };
    }

    let appA: ReturnType<typeof createBugRcaApp> | undefined;
    let appB: ReturnType<typeof createBugRcaApp> | undefined;
    let appC: ReturnType<typeof createBugRcaApp> | undefined;

    try {
        // 1. Seed shared account (for oc_proj_a + oc_proj_b) and separate owner account (oc_proj_c)
        server.store.createUser({
            email: 'dev@company.com',
            password: 'shared-gw-password',
            feishuOpenId: 'ou_dev_owner',
        });
        server.store.createUser({
            email: 'dave@company.com',
            password: 'dave-gw-password',
            feishuOpenId: 'ou_dave_owner',
        });
        const twoUseToken = server.store.createClaimToken({
            email: 'dev@company.com',
            ttlMs: 3600_000,
            maxUses: 2,
            createdBy: 'ou_admin_1',
        });
        const daveToken = server.store.createClaimToken({
            email: 'dave@company.com',
            ttlMs: 3600_000,
            maxUses: 2,
            createdBy: 'ou_admin_1',
        });

        // 2. Claim oc_proj_a + oc_proj_b with dev's single 2-use token, and oc_proj_c with dave's token
        await feishu.emitMessage({
            messageId: 'm_claim_a',
            chatId: 'oc_proj_a',
            chatType: 'group',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: `@_user_1 claim ${twoUseToken.token}`,
            content: `{"text":"@_user_1 claim ${twoUseToken.token}"}`,
            sender: { openId: 'ou_dev_owner' },
            raw: {},
        });
        await feishu.emitMessage({
            messageId: 'm_claim_b',
            chatId: 'oc_proj_b',
            chatType: 'group',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: `@_user_1 claim ${twoUseToken.token}`,
            content: `{"text":"@_user_1 claim ${twoUseToken.token}"}`,
            sender: { openId: 'ou_dev_owner' },
            raw: {},
        });
        await feishu.emitMessage({
            messageId: 'm_claim_c',
            chatId: 'oc_proj_c',
            chatType: 'group',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: `@_user_1 claim ${daveToken.token}`,
            content: `{"text":"@_user_1 claim ${daveToken.token}"}`,
            sender: { openId: 'ou_dave_owner' },
            raw: {},
        });
        assert.equal(server.store.getClaimToken(twoUseToken.token)?.usedCount, 2);

        await feishu.emitMessage({
            messageId: 'm_add_bob',
            chatId: 'oc_proj_a',
            chatType: 'group',
            messageType: 'text',
            mentions: [
                { key: '@_user_1', openId: BOT_OPEN_ID },
                { key: '@_user_2', openId: 'ou_bob_a', name: 'BobA' },
            ],
            text: '@_user_1 member add @_user_2',
            content: '{"text":"@_user_1 member add @_user_2"}',
            sender: { openId: 'ou_dev_owner' },
            raw: {},
        });
        await feishu.emitMessage({
            messageId: 'm_add_carol',
            chatId: 'oc_proj_b',
            chatType: 'group',
            messageType: 'text',
            mentions: [
                { key: '@_user_1', openId: BOT_OPEN_ID },
                { key: '@_user_2', openId: 'ou_carol_b', name: 'CarolB' },
            ],
            text: '@_user_1 member add @_user_2',
            content: '{"text":"@_user_1 member add @_user_2"}',
            sender: { openId: 'ou_dev_owner' },
            raw: {},
        });

        // 3. Boot two same-account local BugRCA clients (oc_proj_a & oc_proj_b) plus third owner client (oc_proj_c)
        const repoA = await setupLocalRepo('proj-a');
        const repoB = await setupLocalRepo('proj-b');
        const repoC = await setupLocalRepo('proj-c');
        const wsUrl = server.getWsUrl();

        appA = createBugRcaApp(
            {
                configPath: path.join(tmpRoot, 'proj-a', 'bugrca.config.ts'),
                zentao: {
                    baseUrl: 'https://zd.a.local',
                    account: 'a',
                    password: 'p',
                    productIds: [11],
                },
                feishu: {
                    gatewayUrl: wsUrl,
                    email: 'dev@company.com',
                    password: 'shared-gw-password',
                    defaultChatId: 'oc_proj_a',
                    permissionApproval: { enabled: true, timeoutMs: 5_000 },
                },
                session: {
                    repoPath: repoA,
                    worktreeRootDir: path.join(tmpRoot, 'proj-a', 'wt'),
                    workspaceFilePath: path.join(tmpRoot, 'proj-a', 'bugs.code-workspace'),
                    promptTimeoutMs: 30_000,
                },
                agent: {
                    provider: 'opencode',
                    timeoutMs: 30_000,
                    onPermissionRequest: createReadOnlyExecutePermissionHandler(),
                },
                storage: { dbPath: path.join(tmpRoot, 'proj-a', 'client.sqlite') },
                poller: { enabled: false, intervalMs: 60_000, concurrency: 1 },
            },
            {
                createZenTaoClient: () => makeZenTao('RepoA', 11),
                agentClientFactory: makeMockAgent('A') as unknown as NonNullable<Parameters<typeof createBugRcaApp>[1]>['agentClientFactory'],
            },
        );
        appB = createBugRcaApp(
            {
                configPath: path.join(tmpRoot, 'proj-b', 'bugrca.config.ts'),
                zentao: {
                    baseUrl: 'https://zd.b.local',
                    account: 'b',
                    password: 'p',
                    productIds: [22],
                },
                feishu: {
                    gatewayUrl: wsUrl,
                    email: 'dev@company.com',
                    password: 'shared-gw-password',
                    defaultChatId: 'oc_proj_b',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: repoB,
                    worktreeRootDir: path.join(tmpRoot, 'proj-b', 'wt'),
                    workspaceFilePath: path.join(tmpRoot, 'proj-b', 'bugs.code-workspace'),
                    promptTimeoutMs: 30_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
                storage: { dbPath: path.join(tmpRoot, 'proj-b', 'client.sqlite') },
                poller: { enabled: false, intervalMs: 60_000, concurrency: 1 },
            },
            {
                createZenTaoClient: () => makeZenTao('RepoB', 22),
                agentClientFactory: makeMockAgent('B') as unknown as NonNullable<Parameters<typeof createBugRcaApp>[1]>['agentClientFactory'],
            },
        );
        appC = createBugRcaApp(
            {
                configPath: path.join(tmpRoot, 'proj-c', 'bugrca.config.ts'),
                zentao: {
                    baseUrl: 'https://zd.c.local',
                    account: 'c',
                    password: 'p',
                    productIds: [33],
                },
                feishu: {
                    gatewayUrl: wsUrl,
                    email: 'dave@company.com',
                    password: 'dave-gw-password',
                    defaultChatId: 'oc_proj_c',
                    permissionApproval: { enabled: false },
                },
                session: {
                    repoPath: repoC,
                    worktreeRootDir: path.join(tmpRoot, 'proj-c', 'wt'),
                    workspaceFilePath: path.join(tmpRoot, 'proj-c', 'bugs.code-workspace'),
                    promptTimeoutMs: 30_000,
                },
                agent: { provider: 'opencode', timeoutMs: 30_000 },
                storage: { dbPath: path.join(tmpRoot, 'proj-c', 'client.sqlite') },
                poller: { enabled: false, intervalMs: 60_000, concurrency: 1 },
            },
            {
                createZenTaoClient: () => makeZenTao('RepoC', 33),
                agentClientFactory: makeMockAgent('C') as unknown as NonNullable<Parameters<typeof createBugRcaApp>[1]>['agentClientFactory'],
            },
        );

        await Promise.all([appA.start(), appB.start(), appC.start()]);
        const stats = server.getRuntimeStats();
        assert.equal(stats.onlineConnections, 3);
        assert.equal(stats.uniqueOnlineUsers, 2);
        assert.equal(stats.activeGroupRoutes, 3);

        // 4. Owner starts #101 in oc_proj_a (blocks on interactive permission approval) and #202 in oc_proj_b
        await feishu.emitMessage({
            messageId: 'm_a_101',
            chatId: 'oc_proj_a',
            chatType: 'group',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: '@_user_1 101 analysis',
            content: '{"text":"@_user_1 101 analysis"}',
            sender: { openId: 'ou_dev_owner' },
            raw: {},
        });
        await feishu.emitMessage({
            messageId: 'm_b_202',
            chatId: 'oc_proj_b',
            chatType: 'group',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: '@_user_1 202 analysis',
            content: '{"text":"@_user_1 202 analysis"}',
            sender: { openId: 'ou_dev_owner' },
            raw: {},
        });

        // Wait until repo A's permission approval card arrives on m_a_101
        const permDeadline = Date.now() + 2_000;
        while (
            !feishu.repliesFor('m_a_101').some((c) => cardText(c.payload).includes('bugrca_permission')) &&
            Date.now() < permDeadline
        ) {
            await new Promise((resolve) => setTimeout(resolve, 15));
        }
        const permCardEntry = feishu
            .repliesFor('m_a_101')
            .find((c) => cardText(c.payload).includes('bugrca_permission'));
        assert.ok(permCardEntry, 'expected interactive permission card in oc_proj_a');
        const allowPermBtn = extractButtons(permCardEntry.payload).find(
            (b) => b.value?.['decision'] === 'allow_once',
        );
        assert.ok(allowPermBtn?.value);

        // Collaborator Bob cannot approve permission card in oc_proj_a
        const bobPermDenied = await feishu.emitCardAction({
            chatId: 'oc_proj_a',
            openId: 'ou_bob_a',
            messageId: permCardEntry.messageId,
            actionTag: 'button',
            actionValue: allowPermBtn.value,
            raw: {},
        });
        assert.match(String((bobPermDenied?.['toast'] as { content?: string })?.content), /仅群项目管理员/);

        // Owner approves permission card -> resumes repo A cleanly
        const ownerPermResp = await feishu.emitCardAction({
            chatId: 'oc_proj_a',
            openId: 'ou_dev_owner',
            messageId: permCardEntry.messageId,
            actionTag: 'button',
            actionValue: allowPermBtn.value,
            raw: {},
        });
        assert.equal((ownerPermResp?.['toast'] as { type?: string })?.type, 'success');

        await Promise.all([appA.router.waitForIdle(), appB.router.waitForIdle(), appC.router.waitForIdle()]);

        assert.equal(appA.store.getSession(toBugId(101))?.status, 'active');
        assert.equal(appA.store.getSession(toBugId(202)), undefined);
        assert.equal(appB.store.getSession(toBugId(202))?.status, 'active');
        assert.equal(appB.store.getSession(toBugId(101)), undefined);
        assert.equal(appC.store.getSession(toBugId(101)), undefined);

        const repliesA = feishu.repliesFor('m_a_101');
        const completionCardA = repliesA.find((c) => cardText(c.payload).includes('Repo A 根因分析完成'));
        assert.ok(completionCardA, 'expected Repo A completion card');
        const cardAId = completionCardA.messageId;
        assert.equal(appA.store.findByFeishuMessageId(cardAId)?.chatType, 'group');

        // Also check super-admin kick disconnects Dave's client cleanly without disrupting Alice
        await feishu.emitMessage({
            messageId: 'm_kick_dave',
            chatId: 'oc_dm_adm1',
            chatType: 'p2p',
            messageType: 'text',
            text: '/user kick dave@company.com',
            content: '{"text":"/user kick dave@company.com"}',
            sender: { openId: 'ou_admin_1' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_kick_dave')[0]!.payload), /共断开 1 个/);

        async function waitUntil(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
            const deadline = Date.now() + timeoutMs;
            while (!pred() && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        }

        // 5. Bob (collaborator in A) can quote-reply to A's card, CANNOT run `close` in A, and CANNOT access B
        await feishu.emitMessage({
            messageId: 'm_bob_q_a',
            chatId: 'oc_proj_a',
            chatType: 'group',
            messageType: 'text',
            parentId: cardAId,
            text: '/var/log/a.log why?',
            content: '{"text":"/var/log/a.log why?"}',
            sender: { openId: 'ou_bob_a' },
            raw: {},
        });
        await waitUntil(() => feishu.repliesFor('m_bob_q_a').length >= 1);
        await appA.router.waitForIdle();
        assert.equal(promptsSeenA.length, 1);
        assert.equal(promptsSeenA[0]?.prompt, '/var/log/a.log why?');
        assert.equal(promptsSeenB.length, 0);

        await feishu.emitMessage({
            messageId: 'm_bob_close_a',
            chatId: 'oc_proj_a',
            chatType: 'group',
            messageType: 'text',
            parentId: cardAId,
            text: 'close',
            content: '{"text":"close"}',
            sender: { openId: 'ou_bob_a' },
            raw: {},
        });
        await waitUntil(() => feishu.repliesFor('m_bob_close_a').length >= 1);
        assert.match(cardText(feishu.repliesFor('m_bob_close_a')[0]!.payload), /权限不足/);
        assert.equal(appA.store.getSession(toBugId(101))?.status, 'active');

        await feishu.emitMessage({
            messageId: 'm_bob_cross_b',
            chatId: 'oc_proj_b',
            chatType: 'group',
            messageType: 'text',
            mentions: [{ key: '@_user_1', openId: BOT_OPEN_ID }],
            text: '@_user_1 202 status',
            content: '{"text":"@_user_1 202 status"}',
            sender: { openId: 'ou_bob_a' },
            raw: {},
        });
        assert.match(cardText(feishu.repliesFor('m_bob_cross_b')[0]!.payload), /无操作权限/);
        assert.equal(feishu.repliesFor('m_bob_cross_b').length, 1);

        // 6. Unmentioned inter-member chatter produces ZERO gateway responses or client routing
        const countBefore = feishu.sentCards.length;
        await feishu.emitMessage({
            messageId: 'm_chatter_ab',
            chatId: 'oc_proj_a',
            chatType: 'group',
            messageType: 'text',
            text: '中午吃什么？',
            content: '{"text":"中午吃什么？"}',
            sender: { openId: 'ou_outsider' },
            raw: {},
        });
        assert.equal(feishu.sentCards.length, countBefore);
    } finally {
        await Promise.all([appA?.stop(), appB?.stop(), appC?.stop()]);
        await server.stop();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('GatewayControl forwards authorized collaborator card actions opaquely with senderRole for client enforcement', async () => {
    const feishu = new FakeGatewayFeishuClient();
    const server = new GatewayServer({
        config: makeGatewayConfig(
            {},
            {},
            {
                seedUsers: [
                    { email: 'owner@company.com', password: 'pw1', feishuOpenId: 'ou_owner' },
                ],
            },
        ),
        feishuClient: feishu,
    });
    await server.start();

    let client: GatewayClient | undefined;
    try {
        const claim = server.store.createClaimToken({
            email: 'owner@company.com',
            ttlMs: 60_000,
            createdBy: 'test',
        });
        server.store.redeemClaimToken({
            token: claim.token,
            chatId: 'oc_opaque',
            openId: 'ou_owner',
        });
        server.store.addGroupMember({
            chatId: 'oc_opaque',
            openId: 'ou_collab',
            addedByOpenId: 'ou_owner',
        });

        client = new GatewayClient({
            gatewayUrl: server.getWsUrl(),
            email: 'owner@company.com',
            password: 'pw1',
            claimedChatIds: ['oc_opaque'],
        });
        const seenActions: CardActionEvent[] = [];
        client.onCardAction(async (evt) => {
            seenActions.push(evt);
            return {
                toast: {
                    type: 'info',
                    content: `client-handled:${evt.senderRole}:${String(evt.actionValue?.['kind'])}`,
                },
            };
        });
        await client.start();

        // Authorized collaborator clicking any custom client card kind is forwarded opaquely with senderRole
        const collabResp = await feishu.emitCardAction({
            chatId: 'oc_opaque',
            openId: 'ou_collab',
            messageId: 'om_custom_1',
            actionTag: 'button',
            actionValue: { kind: 'custom_client_action', bugId: 42 },
            raw: {},
        });
        assert.equal(seenActions.length, 1);
        assert.equal(seenActions[0]?.senderRole, 'collaborator');
        assert.equal(seenActions[0]?.actionValue?.['kind'], 'custom_client_action');
        assert.equal(
            (collabResp?.['toast'] as { content?: string })?.content,
            'client-handled:collaborator:custom_client_action',
        );

        // Unauthorized non-member is still blocked at Gateway before forwarding
        const strangerResp = await feishu.emitCardAction({
            chatId: 'oc_opaque',
            openId: 'ou_stranger',
            messageId: 'om_custom_1',
            actionTag: 'button',
            actionValue: { kind: 'custom_client_action', bugId: 42 },
            raw: {},
        });
        assert.equal(seenActions.length, 1);
        assert.match(String((strangerResp?.['toast'] as { content?: string })?.content), /无权限/);
    } finally {
        await client?.stop();
        await server.stop();
    }
});

test('GatewayServer handles rpc.upload_image, returns imageKey, and rejects malformed base64', async () => {
    const feishu = new FakeGatewayFeishuClient();
    const server = new GatewayServer({
        config: makeGatewayConfig(
            {},
            {},
            {
                seedUsers: [{ email: 'owner@company.com', password: 'pw', feishuOpenId: 'ou_owner' }],
            },
        ),
        feishuClient: feishu,
    });
    let client: GatewayClient | undefined;
    try {
        await server.start();
        const claim1 = server.store.createClaimToken({
            email: 'owner@company.com',
            ttlMs: 60_000,
            createdBy: 'test',
        });
        server.store.redeemClaimToken({
            token: claim1.token,
            chatId: 'oc_img_1',
            openId: 'ou_owner',
        });
        const claim2 = server.store.createClaimToken({
            email: 'owner@company.com',
            ttlMs: 60_000,
            createdBy: 'test',
        });
        server.store.redeemClaimToken({
            token: claim2.token,
            chatId: 'oc_img_2',
            openId: 'ou_owner',
        });

        client = new GatewayClient({
            gatewayUrl: server.getWsUrl(),
            email: 'owner@company.com',
            password: 'pw',
            claimedChatIds: ['oc_img_1'],
        });
        await client.start();

        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const uploaded = await client.uploadImage(pngBytes);
        assert.equal(uploaded.imageKey, 'img_v3_mock_1');
        assert.equal(feishu.uploadedImages.length, 1);
        assert.deepEqual(feishu.uploadedImages[0], pngBytes);

        const card = client
            .createCard()
            .setTitle('QR Card', 'blue')
            .addImage(uploaded.imageKey, 'QR')
            .build();
        const imgEl = card.body.elements.find((el) => el.tag === 'img');
        assert.ok(imgEl && 'img_key' in imgEl && imgEl.img_key === 'img_v3_mock_1');

        // Send a malformed base64 rpc.upload_image directly over raw WS and verify 400 rejection
        const ws = new WebSocket(server.getWsUrl());
        const rpcErr = await new Promise<Record<string, unknown>>((resolve, reject) => {
            ws.once('error', reject);
            ws.on('message', (data) => {
                const msg = JSON.parse(String(data)) as Record<string, unknown>;
                if (msg['type'] === 'auth_ok') {
                    ws.send(
                        JSON.stringify({
                            type: 'rpc.upload_image',
                            rpcId: 'bad_b64_1',
                            imageBase64: 'not!valid!base64@@@',
                        }),
                    );
                } else if (msg['type'] === 'rpc.result' && msg['rpcId'] === 'bad_b64_1') {
                    resolve(msg);
                }
            });
            ws.once('open', () => {
                ws.send(
                    JSON.stringify({
                        type: 'auth',
                        email: 'owner@company.com',
                        password: 'pw',
                        claimedChatIds: ['oc_img_2'],
                    }),
                );
            });
        });
        ws.close();
        assert.equal(rpcErr['ok'], false);
        assert.equal(rpcErr['code'], 400);
        assert.equal(feishu.uploadedImages.length, 1);
    } finally {
        await client?.stop();
        await server.stop();
    }
});
