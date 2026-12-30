import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CardBuilder,
    NotificationError,
    formatMarkdownForFeishuCardV2,
    hasBotMention,
    parseBotAddedEvent,
    parseCardActionEvent,
    parseMessageEvent,
    resolveDefaultReceiverTarget,
    stripBotMentions,
} from '@bugrca/shared';
import {
    BotApi,
    ChatApi,
    ContactApi,
    EventReceiver,
    LarkManager,
    MessageApi,
} from '@bugrca/gateway';

test('MessageApi retries transient socket hang up with the same idempotency uuid', async () => {
    const seenUuids: Array<string | undefined> = [];
    let attempt = 0;

    const fakeManager = {
        getClient: () => ({
            im: {
                message: {
                    reply: async (payload: { data?: { uuid?: string } }) => {
                        attempt += 1;
                        seenUuids.push(payload.data?.uuid);
                        if (attempt === 1) {
                            throw new Error('socket hang up');
                        }
                        return {
                            code: 0,
                            data: {
                                message_id: 'om_retry_ok',
                                chat_id: 'oc_1',
                            },
                        };
                    },
                    create: async () => ({ code: 0, data: { message_id: 'om_create_ok' } }),
                },
            },
        }),
        getConfig: () => ({ appId: 'id', appSecret: 'sec' }),
    } as unknown as LarkManager;

    const api = new MessageApi(fakeManager, { maxRetries: 2, retryDelayMs: 0 });
    const result = await api.replyCard('om_orig', { elements: [] });

    assert.equal(attempt, 2);
    assert.equal(result.messageId, 'om_retry_ok');
    assert.equal(typeof seenUuids[0], 'string');
    assert.ok(seenUuids[0]!.length > 0);
    assert.equal(seenUuids[0], seenUuids[1]);
});

test('MessageApi does not retry non-transient 4xx or Feishu business errors', async () => {
    let businessAttempts = 0;
    const businessManager = {
        getClient: () => ({
            im: {
                message: {
                    reply: async () => {
                        businessAttempts += 1;
                        return { code: 230001, msg: 'invalid message_id' };
                    },
                    create: async () => ({ code: 0, data: { message_id: 'om_ok' } }),
                },
            },
        }),
        getConfig: () => ({ appId: 'id', appSecret: 'sec' }),
    } as unknown as LarkManager;

    const businessApi = new MessageApi(businessManager, { maxRetries: 2, retryDelayMs: 0 });
    await assert.rejects(
        () => businessApi.replyCard('om_bad', { elements: [] }),
        (err: unknown) => err instanceof NotificationError && err.code === 230001,
    );
    assert.equal(businessAttempts, 1);

    let clientErrAttempts = 0;
    const clientErrManager = {
        getClient: () => ({
            im: {
                message: {
                    reply: async () => {
                        clientErrAttempts += 1;
                        throw Object.assign(new Error('Request failed with status code 400'), {
                            response: { status: 400, data: { code: 99991663, msg: 'bad request' } },
                        });
                    },
                    create: async () => ({ code: 0, data: { message_id: 'om_ok' } }),
                },
            },
        }),
        getConfig: () => ({ appId: 'id', appSecret: 'sec' }),
    } as unknown as LarkManager;

    const clientErrApi = new MessageApi(clientErrManager, { maxRetries: 2, retryDelayMs: 0 });
    await assert.rejects(
        () => clientErrApi.replyCard('om_bad', { elements: [] }),
        (err: unknown) => err instanceof NotificationError && err.code === 99991663,
    );
    assert.equal(clientErrAttempts, 1);
});

test('MessageApi.patchCard updates existing cards and retries transient errors, and parseCardActionEvent handles JSON string values', async () => {
    let patchCalls = 0;
    let patchedMessageId: string | undefined;
    let patchedContent: string | undefined;

    const manager = {
        getClient: () => ({
            im: {
                message: {
                    patch: async (payload: { path?: { message_id?: string }; data?: { content?: string } }) => {
                        patchCalls += 1;
                        if (patchCalls === 1) {
                            throw new Error('socket hang up');
                        }
                        patchedMessageId = payload.path?.message_id;
                        patchedContent = payload.data?.content;
                        return { code: 0, data: {} };
                    },
                    reply: async () => ({ code: 0, data: { message_id: 'om_r' } }),
                    create: async () => ({ code: 0, data: { message_id: 'om_c' } }),
                },
            },
        }),
        getConfig: () => ({ appId: 'id', appSecret: 'sec' }),
    } as unknown as LarkManager;

    const api = new MessageApi(manager, { maxRetries: 2, retryDelayMs: 0 });
    await api.patchCard('om_card_1', { elements: [{ tag: 'hr' }] });

    assert.equal(patchCalls, 2);
    assert.equal(patchedMessageId, 'om_card_1');
    assert.equal(patchedContent, '{"elements":[{"tag":"hr"}]}');

    const parsed = parseCardActionEvent({
        context: { open_message_id: 'om_card_1' },
        operator: { open_id: 'ou_1' },
        action: {
            tag: 'button',
            value: JSON.stringify({ kind: 'bugrca_permission', requestId: 'req-1', decision: 'allow_once' }),
        },
    });
    assert.equal(parsed.messageId, 'om_card_1');
    assert.equal(parsed.openId, 'ou_1');
    assert.deepEqual(parsed.actionValue, {
        kind: 'bugrca_permission',
        requestId: 'req-1',
        decision: 'allow_once',
    });
});

test('MessageApi resolves defaultUserId, defaultOpenId, and defaultChatId in priority order', async () => {
    assert.deepEqual(
        resolveDefaultReceiverTarget({
            defaultUserId: ' u_123 ',
            defaultOpenId: 'ou_123',
            defaultChatId: 'oc_123',
        }),
        { type: 'user_id', id: 'u_123' },
    );
    assert.deepEqual(
        resolveDefaultReceiverTarget({ defaultOpenId: 'ou_123', defaultChatId: 'oc_123' }),
        { type: 'open_id', id: 'ou_123' },
    );
    assert.deepEqual(resolveDefaultReceiverTarget({ defaultChatId: 'oc_123' }), {
        type: 'chat_id',
        id: 'oc_123',
    });
    assert.equal(resolveDefaultReceiverTarget({}), undefined);

    const calls: Array<{ receiveIdType: string | undefined; receiveId: string | undefined }> = [];
    const manager = {
        getClient: () => ({
            im: {
                message: {
                    create: async (payload: {
                        params?: { receive_id_type?: string };
                        data?: { receive_id?: string };
                    }) => {
                        calls.push({
                            receiveIdType: payload.params?.receive_id_type,
                            receiveId: payload.data?.receive_id,
                        });
                        return { code: 0, data: { message_id: 'om_uid_1', chat_id: 'oc_dm_1' } };
                    },
                },
            },
        }),
        getConfig: () => ({ appId: 'id', appSecret: 'sec', defaultUserId: 'u_alice' }),
    } as unknown as LarkManager;

    const api = new MessageApi(manager, { maxRetries: 0 });
    const sent = await api.sendCard(undefined, { elements: [] });
    assert.equal(sent.messageId, 'om_uid_1');
    assert.equal(sent.chatId, 'oc_dm_1');
    assert.deepEqual(calls, [{ receiveIdType: 'user_id', receiveId: 'u_alice' }]);
});


function assertValidFeishuPanelPadding(value: string | undefined, label: string): void {
    assert.equal(typeof value, 'string', `${label} must be defined`);
    assert.match(
        value!,
        /^(?:\d+px|\d+px \d+px \d+px \d+px)$/,
        `${label} must use single-value or 4-value px syntax, got: ${value}`,
    );
    for (const part of value!.split(' ')) {
        const px = Number.parseInt(part.slice(0, -2), 10);
        assert.ok(px >= 0 && px <= 28, `${label} value ${part} must be within [0, 28]px`);
    }
}

test('CardBuilder emits valid Feishu Card JSON 2.0 payloads without deprecated 1.0 constructs', () => {
    const payload = new CardBuilder()
        .setTitle('#463845 Radio no audio')
        .setIcon('bug_outlined', 'green')
        .setSubtitle('Secondary detail')
        .addHeaderTag('已锁定', 'orange')
        .addHeaderTag('二号标签', 'blue')
        .addHeaderTag('三号标签', 'neutral')
        .addHeaderTag('超限标签', 'red')
        .setCardLink('https://zd.example.com/bug-view-463845.html')
        .addMarkdown('芯片未返回 CTS 握手超时。')
        .addCollapsiblePanel({
            title: '查看详细报告（约 500 字）',
            expanded: false,
            markdown: '## 关键证据\n- SPI timeout',
        })
        .addFields([
            { label: '禅道状态', value: 'active' },
            { label: '本地会话', value: 'force' },
        ])
        .addNote('发送 /463845 你的问题 可继续追问')
        .addButton('继续分析', {
            type: 'primary',
            value: { kind: 'bugrca_continue', bugId: 463845 },
        })
        .addButton('打开链接', {
            type: 'default',
            url: 'https://zd.example.com/bug-view-463845.html',
        })
        .build();

    assert.equal(payload.schema, '2.0');
    assert.deepEqual(payload.config, { update_multi: true, width_mode: 'fill' });
    assert.equal(payload.card_link?.url, 'https://zd.example.com/bug-view-463845.html');
    assert.equal(payload.header?.title.content, '#463845 Radio no audio');
    assert.equal(payload.header?.template, 'wathet');
    assert.deepEqual(payload.header?.icon, {
        tag: 'standard_icon',
        token: 'bug_outlined',
        color: 'green',
    });
    assert.equal(payload.header?.subtitle?.content, 'Secondary detail');
    assert.equal(payload.header?.text_tag_list?.length, 3);
    assert.equal(payload.header?.text_tag_list?.[0]?.text.content, '已锁定');
    assert.equal(payload.body.padding, '12px 16px 12px 16px');
    assert.equal(payload.body.vertical_spacing, '10px');

    assert.equal(payload.body.elements[0]?.tag, 'markdown');
    const panel = payload.body.elements[1] as {
        tag: string;
        padding?: string;
        vertical_spacing?: string;
        background_color?: string;
        border?: { color?: string; corner_radius?: string };
        header?: { padding?: string; background_color?: string };
    };
    assert.equal(panel.tag, 'collapsible_panel');
    assert.equal(panel.background_color, undefined);
    assert.equal(panel.padding, '8px 12px 8px 12px');
    assert.equal(panel.header?.padding, '4px 8px 4px 8px');
    assert.equal(panel.header?.background_color, 'grey-50');
    assert.equal(panel.vertical_spacing, '8px');
    assert.equal(panel.border?.color, 'grey-200');
    assert.equal(panel.border?.corner_radius, '8px');
    assertValidFeishuPanelPadding(panel.padding, 'collapsible_panel.padding');
    assertValidFeishuPanelPadding(panel.header?.padding, 'collapsible_panel.header.padding');

    const fieldRow = payload.body.elements[2] as {
        tag: string;
        horizontal_spacing?: string;
    };
    assert.equal(fieldRow.tag, 'column_set');
    assert.equal(fieldRow.horizontal_spacing, '12px');

    const kpiCard = new CardBuilder()
        .setTitle('KPI Test')
        .addKpiRow([{ label: '在线', value: 2, color: 'green' }])
        .build();
    const kpiRow = kpiCard.body.elements[0] as Record<string, unknown>;
    assert.equal(kpiRow['tag'], 'column_set');
    assert.equal('padding' in kpiRow, false);
    assert.equal(kpiRow['background_style'], 'grey');
    assert.equal(payload.body.elements[3]?.tag, 'hr');
    assert.equal(payload.body.elements[4]?.tag, 'markdown');
    assert.equal(
        (payload.body.elements[4] as { text_size?: string }).text_size,
        'notation',
    );
    const buttonRow = payload.body.elements[5] as {
        tag: string;
        horizontal_spacing?: string;
        columns: Array<{ width?: string; elements: Array<{ tag: string; behaviors?: unknown[] }> }>;
    };
    assert.equal(buttonRow.tag, 'column_set');
    assert.equal(buttonRow.horizontal_spacing, '8px');
    assert.equal(buttonRow.columns.length, 2);
    assert.equal(buttonRow.columns[0]?.width, 'auto');
    assert.deepEqual(buttonRow.columns[0]?.elements[0]?.behaviors, [
        { type: 'callback', value: { kind: 'bugrca_continue', bugId: 463845 } },
    ]);
    assert.deepEqual(buttonRow.columns[1]?.elements[0]?.behaviors, [
        {
            type: 'open_url',
            default_url: 'https://zd.example.com/bug-view-463845.html',
            pc_url: 'https://zd.example.com/bug-view-463845.html',
            android_url: 'https://zd.example.com/bug-view-463845.html',
            ios_url: 'https://zd.example.com/bug-view-463845.html',
        },
    ]);

    const json = JSON.stringify(payload);
    assert.doesNotMatch(json, /"wide_screen_mode"/);
    assert.doesNotMatch(json, /"tag":"note"/);
    assert.doesNotMatch(json, /"tag":"action"/);
    assert.doesNotMatch(json, /"fields":/);
});

test('parseMessageEvent and MessageApi propagate reply/thread context fields (rootId, parentId, threadId)', async () => {
    const withContext = parseMessageEvent({
        message: {
            message_id: 'om_user_reply_2',
            root_id: 'om_root_1',
            parent_id: 'om_bot_card_1',
            thread_id: 'omt_thread_1',
            chat_id: 'oc_p2p_1',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: '为什么句柄为 -1？' }),
        },
        sender: {
            sender_id: { open_id: 'ou_1', user_id: 'u_1' },
            sender_type: 'user',
        },
    });
    assert.equal(withContext.messageId, 'om_user_reply_2');
    assert.equal(withContext.rootId, 'om_root_1');
    assert.equal(withContext.parentId, 'om_bot_card_1');
    assert.equal(withContext.threadId, 'omt_thread_1');
    assert.equal(withContext.text, '为什么句柄为 -1？');

    const withoutContext = parseMessageEvent({
        message: {
            message_id: 'om_user_plain',
            root_id: '   ',
            chat_id: 'oc_p2p_1',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: '/help' }),
        },
    });
    assert.equal('rootId' in withoutContext, false);
    assert.equal('parentId' in withoutContext, false);
    assert.equal('threadId' in withoutContext, false);

    const manager = {
        getClient: () => ({
            im: {
                message: {
                    reply: async () => ({
                        code: 0,
                        data: {
                            message_id: 'om_reply_card_9',
                            root_id: 'om_root_1',
                            parent_id: 'om_user_reply_2',
                            thread_id: 'omt_thread_1',
                            chat_id: 'oc_p2p_1',
                            create_time: '1700000000000',
                        },
                    }),
                    create: async () => ({
                        code: 0,
                        data: {
                            message_id: 'om_send_card_1',
                            thread_id: 'omt_new_1',
                            chat_id: 'oc_p2p_1',
                        },
                    }),
                },
            },
        }),
        getConfig: () => ({ appId: 'id', appSecret: 'sec', defaultChatId: 'oc_p2p_1' }),
    } as unknown as LarkManager;

    const api = new MessageApi(manager, { maxRetries: 0 });
    const replied = await api.replyCard('om_user_reply_2', { elements: [] });
    assert.equal(replied.messageId, 'om_reply_card_9');
    assert.equal(replied.rootId, 'om_root_1');
    assert.equal(replied.parentId, 'om_user_reply_2');
    assert.equal(replied.threadId, 'omt_thread_1');
    assert.equal(replied.chatId, 'oc_p2p_1');
    assert.equal(replied.createTime, '1700000000000');

    const sent = await api.sendCard(undefined, { elements: [] });
    assert.equal(sent.messageId, 'om_send_card_1');
    assert.equal(sent.threadId, 'omt_new_1');
    assert.equal('rootId' in sent, false);
});

test('EventReceiver deduplicates redelivered im.message.receive_v1 events with bounded TTL while allowing repeated card actions', async () => {
    let nowMs = 1_000_000;
    let capturedDispatcher:
        | { handles: Map<string, (data: unknown) => Promise<unknown>> }
        | undefined;

    const fakeManager = {
        getWSClient: () => ({
            start: async ({ eventDispatcher }: { eventDispatcher: typeof capturedDispatcher }) => {
                capturedDispatcher = eventDispatcher;
            },
        }),
        closeWSClient: async () => undefined,
        getConnectionStatus: () => 'connected',
    } as unknown as LarkManager;

    const receiver = new EventReceiver(fakeManager, {
        dedupTtlMs: 5_000,
        dedupMaxEntries: 2,
        now: () => nowMs,
    });

    const receivedMessages: string[] = [];
    const receivedCardActions: string[] = [];
    receiver.onMessage(async (event) => {
        receivedMessages.push(`${event.messageId}:${event.text}`);
    });
    receiver.onCardAction(async (event) => {
        receivedCardActions.push(JSON.stringify(event.actionValue));
        return { toast: { type: 'info', content: 'ok' } };
    });

    await receiver.start();
    assert.ok(capturedDispatcher);
    const onMessageHandle = capturedDispatcher.handles.get('im.message.receive_v1');
    const onCardActionHandle = capturedDispatcher.handles.get('card.action.trigger');
    assert.ok(onMessageHandle);
    assert.ok(onCardActionHandle);

    const makeMsgEvent = (messageId: string, text: string) => ({
        message: {
            message_id: messageId,
            chat_id: 'oc_1',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text }),
        },
        sender: { sender_id: { open_id: 'ou_1' } },
    });

    // First delivery dispatches; duplicate within TTL is dropped
    await onMessageHandle(makeMsgEvent('om_1', 'first'));
    await onMessageHandle(makeMsgEvent('om_1', 'duplicate'));
    assert.deepEqual(receivedMessages, ['om_1:first']);

    // Bounded capacity (maxEntries=2) evicts oldest once m2 and m3 fill capacity
    nowMs += 100;
    await onMessageHandle(makeMsgEvent('om_2', 'second'));
    nowMs += 100;
    await onMessageHandle(makeMsgEvent('om_3', 'third'));
    // om_1 was evicted when om_3 was recorded, so re-receiving om_1 is treated as fresh
    await onMessageHandle(makeMsgEvent('om_1', 'after-evict'));
    assert.deepEqual(receivedMessages, ['om_1:first', 'om_2:second', 'om_3:third', 'om_1:after-evict']);

    // Advancing beyond TTL also expires entries
    nowMs += 6_000;
    await onMessageHandle(makeMsgEvent('om_3', 'after-ttl'));
    assert.deepEqual(receivedMessages, [
        'om_1:first',
        'om_2:second',
        'om_3:third',
        'om_1:after-evict',
        'om_3:after-ttl',
    ]);

    // card.action.trigger is never deduplicated
    const cardEvent = {
        open_message_id: 'om_card_1',
        action: { tag: 'button', value: { kind: 'bugrca_continue', bugId: 100 } },
    };
    await onCardActionHandle(cardEvent);
    await onCardActionHandle(cardEvent);
    assert.equal(receivedCardActions.length, 2);

    await receiver.stop();
});

test('parseMessageEvent and parseBotAddedEvent extract mentions, tenant keys, and operators', () => {
    const msg = parseMessageEvent({
        tenant_key: 'tk_env',
        message: {
            message_id: 'om_group_1',
            chat_id: 'oc_group_1',
            chat_type: 'group',
            message_type: 'text',
            content: JSON.stringify({ text: '@_user_1 member add @_user_2' }),
            mentions: [
                {
                    key: '@_user_1',
                    name: 'BugRCA',
                    id: { open_id: 'ou_bot' },
                },
                {
                    key: '@_user_2',
                    name: '张三',
                    id: { open_id: 'ou_zs', user_id: 'u_zs', union_id: 'on_zs' },
                    tenant_key: 'tk_partner',
                },
            ],
        },
        sender: {
            sender_id: { open_id: 'ou_owner', user_id: 'u_owner' },
            sender_type: 'user',
            tenant_key: 'tk_owner',
        },
    });

    assert.equal(msg.tenantKey, 'tk_owner');
    assert.equal(msg.sender?.tenantKey, 'tk_owner');
    assert.deepEqual(msg.mentions, [
        { key: '@_user_1', name: 'BugRCA', openId: 'ou_bot' },
        {
            key: '@_user_2',
            name: '张三',
            openId: 'ou_zs',
            userId: 'u_zs',
            unionId: 'on_zs',
            tenantKey: 'tk_partner',
        },
    ]);

    const added = parseBotAddedEvent({
        chat_id: 'oc_ext_1',
        tenant_key: 'tk_bot',
        operator_tenant_key: 'tk_ext',
        external: true,
        i18n_names: { zh_cn: '外部排查群' },
        operator_id: { open_id: 'ou_ext_1', union_id: 'on_ext_1' },
    });
    assert.deepEqual(added, {
        chatId: 'oc_ext_1',
        chatName: '外部排查群',
        external: true,
        tenantKey: 'tk_bot',
        operatorTenantKey: 'tk_ext',
        operator: { openId: 'ou_ext_1', unionId: 'on_ext_1', tenantKey: 'tk_ext' },
        raw: added.raw,
    });
});

test('BotApi, ChatApi, and ContactApi resolve bot info with cache, leave groups, and look up openIds by email', async () => {
    const manager = new LarkManager({ appId: 'cli_test_app', appSecret: 'sec_test' });
    let infoCalls = 0;
    let leftPayload: unknown;
    let lookupPayload: unknown;

    const fakeClient = {
        request: async () => {
            infoCalls += 1;
            return { code: 0, bot: { open_id: 'ou_bot_self', app_name: 'BugRCA Bot' } };
        },
        im: {
            v1: {
                chatMembers: {
                    delete: async (payload: unknown) => {
                        leftPayload = payload;
                        return { code: 0, data: {} };
                    },
                },
            },
        },
        contact: {
            v3: {
                user: {
                    batchGetId: async (payload: unknown) => {
                        lookupPayload = payload;
                        return {
                            code: 0,
                            data: {
                                user_list: [
                                    { email: 'alice@example.com', user_id: 'ou_alice' },
                                    { email: 'missing@example.com' },
                                ],
                            },
                        };
                    },
                },
            },
        },
    };
    (manager as unknown as { httpClient: unknown }).httpClient = fakeClient;

    const botApi = new BotApi(manager);
    const chatApi = new ChatApi(manager);
    const contactApi = new ContactApi(manager);

    const info1 = await botApi.resolveBotInfo();
    const info2 = await botApi.resolveBotInfo();
    assert.equal(infoCalls, 1);
    assert.deepEqual(info1, { openId: 'ou_bot_self', appName: 'BugRCA Bot' });
    assert.deepEqual(info2, info1);

    await chatApi.leaveGroup('oc_bad_group');
    assert.deepEqual(leftPayload, {
        path: { chat_id: 'oc_bad_group' },
        params: { member_id_type: 'app_id' },
        data: { id_list: ['cli_test_app'] },
    });

    const resolvedUsers = await contactApi.lookupUserIdsByEmails([
        ' alice@example.com ',
        'missing@example.com',
    ]);
    assert.deepEqual(lookupPayload, {
        params: { user_id_type: 'open_id' },
        data: { emails: ['alice@example.com', 'missing@example.com'] },
    });
    assert.deepEqual(resolvedUsers, [
        { email: 'alice@example.com', openId: 'ou_alice' },
        { email: 'missing@example.com' },
    ]);
});

test('EventReceiver dispatches im.chat.member.bot.added_v1 events', async () => {
    let capturedDispatcher:
        | { handles: Map<string, (data: unknown) => Promise<unknown>> }
        | undefined;
    const fakeManager = {
        getWSClient: () => ({
            start: async ({ eventDispatcher }: { eventDispatcher: typeof capturedDispatcher }) => {
                capturedDispatcher = eventDispatcher;
            },
        }),
        closeWSClient: async () => undefined,
        getConnectionStatus: () => 'connected',
    } as unknown as LarkManager;

    const receiver = new EventReceiver(fakeManager);
    const addedEvents: string[] = [];
    receiver.onBotAdded(async (event) => {
        addedEvents.push(`${event.chatId}:${event.operator?.openId}`);
    });

    await receiver.start();
    const onBotAdded = capturedDispatcher?.handles.get('im.chat.member.bot.added_v1');
    assert.ok(onBotAdded);

    await onBotAdded({ chat_id: 'oc_g_1', operator_id: { open_id: 'ou_1' } });
    assert.deepEqual(addedEvents, ['oc_g_1:ou_1']);
    await receiver.stop();
});

test('Notification primitives expose mention stripping and Feishu Card V2 Markdown adaptation', () => {
    const evt = {
        text: '@_user_1 member add @_user_2',
        botOpenId: 'ou_bot',
        mentions: [
            { key: '@_user_1', openId: 'ou_bot', name: 'BugRCA' },
            { key: '@_user_2', openId: 'ou_colleague', name: '张三' },
        ],
    };
    assert.equal(hasBotMention(evt), true);
    const stripped = stripBotMentions(evt);
    assert.equal(stripped.text, 'member add @_user_2');
    assert.equal(stripped.nonBotMentions.length, 1);

    const adapted = formatMarkdownForFeishuCardV2('| 项目 | 状态 |\n| --- | --- |\n| A | OK |');
    assert.match(adapted, /- \*\*A：\*\* OK/);
});

test('LarkManager maps "feishu" and "lark" string domains to SDK URLs for Client and WSClient', () => {
    const feishuMgr = new LarkManager({
        appId: 'cli_test_app',
        appSecret: 'sec_test',
        domain: 'feishu',
    });
    assert.equal(feishuMgr.getClient().domain, 'https://open.feishu.cn');
    const feishuWsConfig = (
        feishuMgr.getWSClient() as unknown as { wsConfig: { getClient: () => { domain: string } } }
    ).wsConfig.getClient();
    assert.equal(feishuWsConfig.domain, 'https://open.feishu.cn');

    const larkMgr = new LarkManager({
        appId: 'cli_test_app',
        appSecret: 'sec_test',
        domain: 'Lark',
    });
    assert.equal(larkMgr.getClient().domain, 'https://open.larksuite.com');

    const customMgr = new LarkManager({
        appId: 'cli_test_app',
        appSecret: 'sec_test',
        domain: ' https://open.internal.example/ ',
    });
    assert.equal(customMgr.getClient().domain, 'https://open.internal.example');
});
