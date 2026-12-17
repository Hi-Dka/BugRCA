import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
