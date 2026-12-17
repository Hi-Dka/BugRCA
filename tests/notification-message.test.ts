import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CardBuilder,
    MessageApi,
    NotificationError,
    resolveDefaultReceiverTarget,
    type LarkManager,
} from '../src/notification';
import { parseCardActionEvent } from '../src/notification/event/parsers';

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
        () => businessApi.replyText('om_bad', 'hi'),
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
        () => clientErrApi.replyText('om_bad', 'hi'),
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
        .setTitle('#463845 Radio no audio', 'green')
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
    assert.equal(payload.header?.subtitle?.content, 'Secondary detail');
    assert.equal(payload.header?.text_tag_list?.length, 3);
    assert.equal(payload.header?.text_tag_list?.[0]?.text.content, '已锁定');

    assert.equal(payload.body.elements[0]?.tag, 'markdown');
    const panel = payload.body.elements[1] as {
        tag: string;
        padding?: string;
        vertical_spacing?: string;
        border?: { corner_radius?: string };
        header?: { padding?: string };
    };
    assert.equal(panel.tag, 'collapsible_panel');
    assert.equal(panel.padding, '8px 12px 8px 12px');
    assert.equal(panel.header?.padding, '4px 8px 4px 8px');
    assert.equal(panel.vertical_spacing, '8px');
    assert.equal(panel.border?.corner_radius, '6px');
    assertValidFeishuPanelPadding(panel.padding, 'collapsible_panel.padding');
    assertValidFeishuPanelPadding(panel.header?.padding, 'collapsible_panel.header.padding');

    const fieldRow = payload.body.elements[2] as {
        tag: string;
        horizontal_spacing?: string;
    };
    assert.equal(fieldRow.tag, 'column_set');
    assert.equal(fieldRow.horizontal_spacing, '12px');
    assert.equal(payload.body.elements[3]?.tag, 'markdown');
    assert.equal(
        (payload.body.elements[3] as { text_size?: string }).text_size,
        'notation',
    );
    const buttonRow = payload.body.elements[4] as {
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
