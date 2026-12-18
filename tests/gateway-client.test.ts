import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import {
    GatewayNotificationClient,
    type GatewayWebSocketLike,
    NotificationError,
} from '../src/notification';
import {
    parseClientToGatewayFrame,
    type GatewayToClientFrame,
} from '../src/gateway/protocol';

class FakeGatewaySocket extends EventEmitter implements GatewayWebSocketLike {
    readyState: number = WebSocket.CONNECTING;
    readonly sent: string[] = [];
    closedArgs: { code?: number; reason?: string } | undefined;
    terminated = false;

    send(data: string): void {
        this.sent.push(data);
    }

    close(code?: number, reason?: string): void {
        this.readyState = WebSocket.CLOSED;
        this.closedArgs = {
            ...(code !== undefined && { code }),
            ...(reason !== undefined && { reason }),
        };
        this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
    }

    terminate(): void {
        this.terminated = true;
        this.readyState = WebSocket.CLOSED;
        this.emit('close', 1006, Buffer.from('terminated'));
    }

    open(): void {
        this.readyState = WebSocket.OPEN;
        this.emit('open');
    }

    pushServerFrame(frame: GatewayToClientFrame): void {
        this.emit('message', Buffer.from(JSON.stringify(frame)));
    }
}

test('GatewayNotificationClient authenticates, tracks botOpenId, forwards RPCs, and returns card_action responses', async () => {
    const sockets: FakeGatewaySocket[] = [];
    const client = new GatewayNotificationClient({
        gatewayUrl: 'ws://127.0.0.1:8787/ws',
        email: 'alice@example.com',
        password: 'secret',
        claimedChatIds: ['oc_group_a'],
        webSocketFactory: () => {
            const ws = new FakeGatewaySocket();
            sockets.push(ws);
            queueMicrotask(() => {
                ws.open();
                const auth = parseClientToGatewayFrame(ws.sent[0]!);
                assert.equal(auth?.type, 'auth');
                ws.pushServerFrame({
                    type: 'auth_ok',
                    clientId: 'client_1',
                    email: 'alice@example.com',
                    botOpenId: 'ou_bot_from_gw',
                    boundChatIds: ['oc_group_a'],
                });
            });
            return ws;
        },
    });

    const receivedMsgs: Array<{ text?: string; botOpenId?: string }> = [];
    client.onMessage((ev) => {
        receivedMsgs.push({
            ...(ev.text !== undefined && { text: ev.text }),
            ...(ev.botOpenId !== undefined && { botOpenId: ev.botOpenId }),
        });
    });
    client.onCardAction((ev) => {
        assert.equal(ev.botOpenId, 'ou_bot_from_gw');
        return { toast: { type: 'success', content: 'approved' } };
    });

    await client.start();
    assert.equal(client.isConnected(), true);
    assert.equal(client.getBotOpenId(), 'ou_bot_from_gw');

    const ws = sockets[0]!;

    // Outbound sendCard / replyCard / patchCard RPCs
    const sendPromise = client.sendCard(undefined, client.createCard().setTitle('Hi', 'blue'));
    const sendReq = parseClientToGatewayFrame(ws.sent[1]!);
    assert.equal(sendReq?.type, 'rpc.send_card');
    assert.deepEqual(sendReq.target, { type: 'chat_id', id: 'oc_group_a' });
    ws.pushServerFrame({
        type: 'rpc.result',
        rpcId: sendReq.rpcId,
        ok: true,
        result: { messageId: 'om_sent_1', chatId: 'oc_group_a' },
    });
    const sendRes = await sendPromise;
    assert.equal(sendRes.messageId, 'om_sent_1');

    const replyPromise = client.replyCard('om_user_1', { elements: [] });
    const replyReq = parseClientToGatewayFrame(ws.sent[2]!);
    assert.equal(replyReq?.type, 'rpc.reply_card');
    ws.pushServerFrame({
        type: 'rpc.result',
        rpcId: replyReq.rpcId,
        ok: true,
        result: { messageId: 'om_reply_1', chatId: 'oc_group_a' },
    });
    const replyRes = await replyPromise;
    assert.equal(replyRes.messageId, 'om_reply_1');

    const patchPromise = client.patchCard('om_reply_1', { elements: [] });
    const patchReq = parseClientToGatewayFrame(ws.sent[3]!);
    assert.equal(patchReq?.type, 'rpc.patch_card');
    ws.pushServerFrame({ type: 'rpc.result', rpcId: patchReq.rpcId, ok: true });
    await patchPromise;

    // Inbound message & synchronous card_action return
    ws.pushServerFrame({
        type: 'event.message',
        event: {
            messageId: 'om_in_1',
            chatId: 'oc_group_a',
            chatType: 'group',
            messageType: 'text',
            text: '1234 analysis',
            content: '{"text":"1234 analysis"}',
            raw: {},
        },
    });
    ws.pushServerFrame({
        type: 'event.card_action',
        callbackId: 'cb_1',
        event: {
            messageId: 'om_reply_1',
            chatId: 'oc_group_a',
            openId: 'ou_owner',
            actionValue: { kind: 'bugrca_permission', requestId: 'r1', decision: 'allow_once' },
            raw: {},
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(receivedMsgs, [{ text: '1234 analysis', botOpenId: 'ou_bot_from_gw' }]);
    const cbFrame = parseClientToGatewayFrame(ws.sent[4]!);
    assert.deepEqual(cbFrame, {
        type: 'event.card_action_result',
        callbackId: 'cb_1',
        response: { toast: { type: 'success', content: 'approved' } },
    });

    await client.stop();
    assert.equal(client.isConnected(), false);
});

test('GatewayNotificationClient rejects terminal auth_error without reconnect and reconnects after transient drop', async () => {
    const authFailClient = new GatewayNotificationClient({
        gatewayUrl: 'ws://127.0.0.1:8787/ws',
        email: 'bad@example.com',
        password: 'wrong',
        claimedChatIds: ['oc_1'],
        webSocketFactory: () => {
            const ws = new FakeGatewaySocket();
            queueMicrotask(() => {
                ws.open();
                ws.pushServerFrame({
                    type: 'auth_error',
                    code: 'UNAUTHORIZED',
                    message: 'Invalid gateway credentials',
                });
            });
            return ws;
        },
    });

    await assert.rejects(
        () => authFailClient.start(),
        (err: unknown) => err instanceof NotificationError && err.code === 401,
    );

    const sockets: FakeGatewaySocket[] = [];
    let attempt = 0;
    const reconnectClient = new GatewayNotificationClient({
        gatewayUrl: 'ws://127.0.0.1:8787/ws',
        email: 'alice@example.com',
        password: 'secret',
        claimedChatIds: ['oc_1'],
        reconnectDelayMs: 15,
        maxReconnectDelayMs: 30,
        webSocketFactory: () => {
            attempt += 1;
            const ws = new FakeGatewaySocket();
            sockets.push(ws);
            queueMicrotask(() => {
                ws.open();
                ws.pushServerFrame({
                    type: 'auth_ok',
                    clientId: `c_${attempt}`,
                    email: 'alice@example.com',
                    boundChatIds: ['oc_1'],
                });
            });
            return ws;
        },
    });

    await reconnectClient.start();
    assert.equal(sockets.length, 1);
    // Simulate unexpected drop -> triggers reconnect
    sockets[0]!.close(1006, 'network lost');
    const deadline = Date.now() + 1000;
    while (sockets.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(sockets.length, 2);
    assert.equal(reconnectClient.isConnected(), true);
    await reconnectClient.stop();
});

test('GatewayNotificationClient sends ping heartbeat, evicts stale connection on missed pong, and stops on kick', async () => {
    const sockets: FakeGatewaySocket[] = [];
    const client = new GatewayNotificationClient({
        gatewayUrl: 'ws://127.0.0.1:8787/ws',
        email: 'alice@example.com',
        password: 'secret',
        claimedChatIds: ['oc_1'],
        heartbeatIntervalMs: 15,
        heartbeatTimeoutMs: 45,
        reconnectDelayMs: 15,
        webSocketFactory: () => {
            const ws = new FakeGatewaySocket();
            sockets.push(ws);
            queueMicrotask(() => {
                ws.open();
                ws.pushServerFrame({
                    type: 'auth_ok',
                    clientId: `c_${sockets.length}`,
                    email: 'alice@example.com',
                    boundChatIds: ['oc_1'],
                });
            });
            return ws;
        },
    });

    await client.start();
    const first = sockets[0]!;
    // Wait without sending pong -> heartbeat timeout terminates first socket and triggers reconnect
    const deadline = Date.now() + 1000;
    while (sockets.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(sockets.length >= 2);
    assert.equal(first.terminated, true);
    assert.ok(first.sent.some((raw) => parseClientToGatewayFrame(raw)?.type === 'ping'));

    // Sending kick terminates cleanly without scheduling another reconnect
    const current = sockets[sockets.length - 1]!;
    const countBeforeKick = sockets.length;
    current.pushServerFrame({ type: 'kick', reason: 'disabled by admin' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(client.isConnected(), false);
    assert.equal(sockets.length, countBeforeKick);
});
