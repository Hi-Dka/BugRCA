import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentError, type PermissionRequestContext } from '@bugrca/client';
import {
    CardBuilder,
    type CardActionEvent,
    type CardActionHandler,
    type FeishuCardPayload,
    type FeishuCardV2Payload,
    type ReceiverTarget,
} from '@bugrca/shared';
import { SessionError } from '@bugrca/client';
import { FeishuPermissionCoordinator, type FeishuPermissionNotificationAdapter } from '@bugrca/client';
import { toBugId } from '@bugrca/client';

class FakePermissionNotification implements FeishuPermissionNotificationAdapter {
    private cardActionHandler: CardActionHandler | undefined;
    public readonly sentCards: Array<{
        kind: 'reply' | 'send';
        target: string;
        payload: FeishuCardV2Payload;
        assignedMessageId: string;
    }> = [];
    public readonly patchedCards: Array<{ messageId: string; payload: FeishuCardV2Payload }> = [];
    public failReply = false;
    public sendDelayMs = 0;
    private seq = 0;

    createCard(): CardBuilder {
        return new CardBuilder();
    }

    onCardAction(handler: CardActionHandler): () => void {
        this.cardActionHandler = handler;
        return () => {
            if (this.cardActionHandler === handler) {
                this.cardActionHandler = undefined;
            }
        };
    }

    async replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ) {
        if (this.sendDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.sendDelayMs));
        }
        if (this.failReply) {
            throw new Error('reply unavailable');
        }
        const payload = (
            card instanceof CardBuilder ? card.build() : card
        ) as FeishuCardV2Payload;
        const assignedMessageId = `om_perm_${++this.seq}`;
        this.sentCards.push({ kind: 'reply', target: messageId, payload, assignedMessageId });
        return { messageId: assignedMessageId };
    }

    async sendCard(
        target: ReceiverTarget | undefined,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ) {
        if (this.sendDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.sendDelayMs));
        }
        const payload = (
            card instanceof CardBuilder ? card.build() : card
        ) as FeishuCardV2Payload;
        const assignedMessageId = `om_perm_${++this.seq}`;
        this.sentCards.push({
            kind: 'send',
            target: target ? `${target.type}:${target.id}` : 'default',
            payload,
            assignedMessageId,
        });
        return { messageId: assignedMessageId };
    }

    async patchCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<void> {
        const payload = (
            card instanceof CardBuilder ? card.build() : card
        ) as FeishuCardV2Payload;
        this.patchedCards.push({ messageId, payload });
    }

    async triggerAction(event: CardActionEvent): Promise<Record<string, unknown> | void> {
        if (!this.cardActionHandler) {
            return undefined;
        }
        return this.cardActionHandler(event);
    }
}

function makePermissionContext(
    overrides: Partial<PermissionRequestContext> = {},
): PermissionRequestContext {
    return {
        sessionId: 'acp-ses-1',
        toolCallId: 'tc-1',
        kind: 'execute',
        title: 'Run shell loop',
        rawInput: { command: 'for f in *.log; do echo "$f"; done' },
        options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
        ],
        rawRequest: {
            sessionId: 'acp-ses-1',
            toolCall: { toolCallId: 'tc-1' },
            options: [],
        },
        ...overrides,
    };
}

function extractButtonValues(payload: FeishuCardV2Payload): Array<Record<string, unknown>> {
    const values: Array<Record<string, unknown>> = [];
    const visitElement = (el: Record<string, unknown>): void => {
        if (el['tag'] === 'button' && Array.isArray(el['behaviors'])) {
            for (const behavior of el['behaviors'] as Array<{
                type?: string;
                value?: Record<string, unknown>;
            }>) {
                if (behavior.type === 'callback' && behavior.value) {
                    values.push(behavior.value);
                }
            }
            return;
        }
        if (el['tag'] === 'column_set' && Array.isArray(el['columns'])) {
            for (const col of el['columns'] as Array<{ elements?: Array<Record<string, unknown>> }>) {
                for (const nested of col.elements ?? []) {
                    visitElement(nested);
                }
            }
        }
    };
    for (const el of payload.body.elements) {
        visitElement(el as Record<string, unknown>);
    }
    return values;
}

test('FeishuPermissionCoordinator sends approval cards and resolves decisions on button clicks', async () => {
    const notification = new FakePermissionNotification();
    const coordinator = new FeishuPermissionCoordinator({
        notification,
        zentaoBaseUrl: 'https://zd.example.com',
        approvalTimeoutMs: 5000,
    });
    coordinator.start();

    try {
        const handler = coordinator.createHandler({
            bugId: toBugId(463845),
            bugTitle: 'Radio fails',
            replyTarget: { messageId: 'om_user_1', chatId: 'oc_1' },
        });

        // 1. User approves with allow_once
        const decisionPromise = handler(makePermissionContext());
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.equal(notification.sentCards.length, 1);
        const firstCard = notification.sentCards[0]!;
        assert.equal(firstCard.kind, 'reply');
        assert.equal(firstCard.target, 'om_user_1');
        assert.equal(firstCard.payload.schema, '2.0');
        assert.equal(firstCard.payload.config?.width_mode, 'fill');
        assert.equal(firstCard.payload.card_link, undefined);
        assert.equal(firstCard.payload.header?.template, 'orange');
        assert.equal(firstCard.payload.header?.icon?.token, 'shield_outlined');
        assert.equal(firstCard.payload.header?.title.content, '#463845 Radio fails');
        assert.equal(firstCard.payload.header?.text_tag_list?.[0]?.text.content, '待确认');
        const buttons = extractButtonValues(firstCard.payload);
        assert.equal(buttons.length, 3);
        const allowValue = buttons.find((b) => b['decision'] === 'allow_once');
        assert.ok(allowValue);

        const callbackResp = await notification.triggerAction({
            messageId: firstCard.assignedMessageId,
            actionTag: 'button',
            actionValue: allowValue,
            raw: {},
        });
        assert.equal(await decisionPromise, 'allow_once');
        assert.equal(coordinator.pendingCount, 0);
        assert.equal(
            (callbackResp?.['toast'] as { type?: string })?.type,
            'success',
        );
        const updatedCard = (callbackResp?.['card'] as { data?: FeishuCardV2Payload })?.data;
        assert.equal(updatedCard?.header?.template, 'green');
        assert.equal(updatedCard?.header?.icon?.color, 'green');
        assert.equal(updatedCard?.header?.text_tag_list?.[0]?.text.content, '已允许');
        assert.equal(extractButtonValues(updatedCard!).length, 0);

        // Duplicate click after resolution returns expired/handled toast
        const duplicateResp = await notification.triggerAction({
            messageId: firstCard.assignedMessageId,
            actionTag: 'button',
            actionValue: allowValue,
            raw: {},
        });
        assert.match(
            String((duplicateResp?.['toast'] as { content?: string })?.content),
            /已处理或已过期/,
        );

        // 2. User rejects when allow_always is not offered -> 2 buttons only, resolves reject_once
        const rejectPromise = handler(
            makePermissionContext({
                toolCallId: 'tc-2',
                options: [
                    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
                ],
            }),
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        const secondCard = notification.sentCards[1]!;
        const secondButtons = extractButtonValues(secondCard.payload);
        assert.equal(secondButtons.length, 2);
        const rejectValue = secondButtons.find((b) => b['decision'] === 'reject_once');
        assert.ok(rejectValue);

        const rejectResp = await notification.triggerAction({
            messageId: secondCard.assignedMessageId,
            actionTag: 'button',
            actionValue: rejectValue,
            raw: {},
        });
        assert.equal(await rejectPromise, 'reject_once');
        assert.equal(
            ((rejectResp?.['card'] as { data?: FeishuCardV2Payload })?.data)?.header?.template,
            'red',
        );
        assert.equal(
            ((rejectResp?.['card'] as { data?: FeishuCardV2Payload })?.data)?.header?.icon?.color,
            'red',
        );
        assert.equal(
            ((rejectResp?.['card'] as { data?: FeishuCardV2Payload })?.data)?.header?.text_tag_list?.[0]?.text
                .content,
            '已拒绝',
        );

        // 3. Approval card uses Card 2.0 markdown code blocks, column_set buttons, and omits card_link
        const dupCmd =
            'cd /tmp/very/long/worktree/path && grep -n "foo" 20250618.log | awk -F: \'$0 ~ /bar/\'';
        const dupPromise = handler(
            makePermissionContext({
                toolCallId: 'tc-dup',
                name: 'shell',
                title: dupCmd,
                rawInput: { command: dupCmd },
                options: [
                    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
                ],
            }),
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        const dupCard = notification.sentCards[2]!;
        assert.equal(dupCard.payload.card_link, undefined);
        const dupSerialized = JSON.stringify(dupCard.payload);
        assert.doesNotMatch(dupSerialized, /工具类型/);
        assert.doesNotMatch(dupSerialized, /工具名称/);
        assert.match(dupSerialized, /"tag":"markdown"/);
        assert.match(dupSerialized, /```bash/);
        assert.match(dupSerialized, /"text_size":"notation"/);
        assert.doesNotMatch(dupSerialized, /"tag":"note"/);
        assert.doesNotMatch(dupSerialized, /"tag":"action"/);
        const dupAllow = extractButtonValues(dupCard.payload).find(
            (b) => b['decision'] === 'allow_once',
        );
        assert.ok(dupAllow);
        await notification.triggerAction({
            messageId: dupCard.assignedMessageId,
            actionTag: 'button',
            actionValue: dupAllow,
            raw: {},
        });
        assert.equal(await dupPromise, 'allow_once');
    } finally {
        coordinator.stop();
    }
});

test('FeishuPermissionCoordinator handles timeout, abort, chat fallback, and missing target fail-closed', async () => {
    const notification = new FakePermissionNotification();
    const coordinator = new FeishuPermissionCoordinator({
        notification,
        defaultChatId: 'oc_default',
        store: {
            listFeishuBindingsByBugId: (id) =>
                id === 463845
                    ? [
                          {
                              messageId: 'om_hist',
                              chatId: 'oc_from_binding',
                              chatType: 'group',
                              bugId: toBugId(463845),
                              createdAt: '2026-12-17T00:00:00.000Z',
                          },
                      ]
                    : [],
        },
        approvalTimeoutMs: 30,
    });
    coordinator.start();

    try {
        // 1. Timeout patches card to grey expired state and returns reject_once
        const bindingHandler = coordinator.createHandler({ bugId: toBugId(463845) });
        const timeoutDecision = await bindingHandler(makePermissionContext({ toolCallId: 'tc-to' }));
        assert.equal(timeoutDecision, 'reject_once');
        assert.equal(notification.sentCards[0]?.kind, 'send');
        assert.equal(notification.sentCards[0]?.target, 'chat_id:oc_from_binding');
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(notification.patchedCards.length, 1);
        assert.equal(notification.patchedCards[0]?.payload.header?.template, 'grey');
        assert.equal(notification.patchedCards[0]?.payload.header?.text_tag_list?.[0]?.text.content, '已超时');
        assert.match(JSON.stringify(notification.patchedCards[0]?.payload), /等待超时/);

        // 2. AbortSignal immediately cancels pending approval and patches card
        const abortController = new AbortController();
        const abortHandler = coordinator.createHandler({
            bugId: toBugId(463846),
            replyTarget: { messageId: 'om_msg_2', chatId: 'oc_2' },
            signal: abortController.signal,
        });
        const longCoordinator = new FeishuPermissionCoordinator({
            notification,
            approvalTimeoutMs: 5000,
        });
        longCoordinator.start();
        const longHandler = longCoordinator.createHandler({
            bugId: toBugId(463846),
            replyTarget: { messageId: 'om_msg_2', chatId: 'oc_2' },
            signal: abortController.signal,
        });
        void abortHandler;
        const abortPromise = longHandler(makePermissionContext({ toolCallId: 'tc-abort' }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        abortController.abort();
        assert.equal(await abortPromise, 'cancel');
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.match(JSON.stringify(notification.patchedCards[1]?.payload), /会话已中止/);
        longCoordinator.stop();
    } finally {
        coordinator.stop();
    }

    // 3. No target available -> immediate fail-closed without sending cards
    const isolatedNotification = new FakePermissionNotification();
    const isolatedCoordinator = new FeishuPermissionCoordinator({
        notification: isolatedNotification,
        approvalTimeoutMs: 5000,
    });
    const noTargetHandler = isolatedCoordinator.createHandler({ bugId: toBugId(999) });
    assert.equal(await noTargetHandler(makePermissionContext()), 'reject_once');
    assert.equal(isolatedNotification.sentCards.length, 0);

    // 4. Default userId target sends permission approval directly via user_id without replyTarget
    const userIdNotification = new FakePermissionNotification();
    const userIdCoordinator = new FeishuPermissionCoordinator({
        notification: userIdNotification,
        defaultUserId: 'emp_yxx',
        defaultChatId: 'oc_fallback',
        approvalTimeoutMs: 5000,
    });
    userIdCoordinator.start();
    try {
        const handler = userIdCoordinator.createHandler({ bugId: toBugId(463900) });
        const pendingDecision = handler(makePermissionContext({ toolCallId: 'tc-uid' }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(userIdNotification.sentCards[0]?.kind, 'send');
        assert.equal(userIdNotification.sentCards[0]?.target, 'user_id:emp_yxx');
        assert.equal(userIdNotification.sentCards[0]?.payload.header?.title.content, 'Bug #463900');
        assert.equal(userIdNotification.sentCards[0]?.payload.card_link, undefined);
        const reqId = /"requestId":"([^"]+)"/.exec(
            JSON.stringify(userIdNotification.sentCards[0]?.payload),
        )?.[1];
        assert.ok(reqId);
        await userIdNotification.triggerAction({
            actionTag: 'button',
            actionValue: { kind: 'bugrca_permission', requestId: reqId, decision: 'allow_once' },
            raw: {},
        });
        assert.equal(await pendingDecision, 'allow_once');
    } finally {
        userIdCoordinator.stop();
    }

    // 5. Fallback to store.getDefaultFeishuTarget when no explicit defaultUserId/OpenId/ChatId configured
    const storeFallbackNotification = new FakePermissionNotification();
    const storeFallbackCoordinator = new FeishuPermissionCoordinator({
        notification: storeFallbackNotification,
        store: {
            listFeishuBindingsByBugId: () => [],
            getDefaultFeishuTarget: () => ({ type: 'user_id', id: 'u_remembered' }),
        },
        approvalTimeoutMs: 30,
    });
    const storeDecision = await storeFallbackCoordinator.createHandler({ bugId: toBugId(463901) })(
        makePermissionContext({ toolCallId: 'tc-store-fb' }),
    );
    assert.equal(storeDecision, 'reject_once');
    assert.equal(storeFallbackNotification.sentCards[0]?.target, 'user_id:u_remembered');

    // 6. Missing or invalid approvalTimeoutMs throws SessionError.validation (no silent default)
    assert.throws(
        () =>
            new FeishuPermissionCoordinator({
                notification: storeFallbackNotification,
                approvalTimeoutMs: undefined as unknown as number,
            }),
        (err: unknown) => err instanceof SessionError && err.kind === 'validation',
    );
    assert.throws(
        () =>
            new FeishuPermissionCoordinator({
                notification: storeFallbackNotification,
                approvalTimeoutMs: 0,
            }),
        (err: unknown) => err instanceof SessionError && err.kind === 'validation',
    );

    // 7. Turn timeout abort reason patches pending card with turn-timeout wording
    const turnToNotification = new FakePermissionNotification();
    const turnToCoordinator = new FeishuPermissionCoordinator({
        notification: turnToNotification,
        approvalTimeoutMs: 5000,
    });
    turnToCoordinator.start();
    try {
        const turnController = new AbortController();
        const turnHandler = turnToCoordinator.createHandler({
            bugId: toBugId(463902),
            replyTarget: { messageId: 'om_turn_to', chatId: 'oc_turn_to' },
            signal: turnController.signal,
        });
        const pendingTurnDecision = turnHandler(makePermissionContext({ toolCallId: 'tc-turn-to' }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        turnController.abort(AgentError.timeout('session/prompt', 60_000));
        assert.equal(await pendingTurnDecision, 'cancel');
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(turnToNotification.patchedCards.length, 1);
        assert.match(JSON.stringify(turnToNotification.patchedCards[0]?.payload), /本轮分析已超时/);
    } finally {
        turnToCoordinator.stop();
    }
});

test('FeishuPermissionCoordinator binds reply cards, patches late-arriving cards after timeout, and enforces operator allowlist', async () => {
    // 1. Timeout fires BEFORE replyCard resolves -> still patches once messageId arrives, and binds card
    const lateNotification = new FakePermissionNotification();
    lateNotification.sendDelayMs = 45;
    const boundInputs: Array<{
        messageId: string;
        bugId: number;
        chatType: string;
        rootId?: string | undefined;
    }> = [];

    const lateCoordinator = new FeishuPermissionCoordinator({
        notification: lateNotification,
        approvalTimeoutMs: 10,
        store: {
            listFeishuBindingsByBugId: () => [],
            bindFeishuMessage: (input) => {
                boundInputs.push({
                    messageId: input.messageId,
                    bugId: Number(input.bugId),
                    chatType: input.chatType,
                    rootId: input.rootId,
                });
                return {
                    messageId: input.messageId,
                    ...(input.rootId !== undefined && { rootId: input.rootId }),
                    chatId: input.chatId,
                    chatType: input.chatType,
                    bugId: toBugId(Number(input.bugId)),
                    createdAt: '2026-12-18T00:00:00.000Z',
                };
            },
        },
    });
    lateCoordinator.start();

    try {
        const decision = await lateCoordinator.createHandler({
            bugId: toBugId(463950),
            replyTarget: { messageId: 'om_trigger_late', chatId: 'oc_late' },
        })(makePermissionContext({ toolCallId: 'tc-late-race' }));
        assert.equal(decision, 'reject_once');
        assert.equal(lateNotification.patchedCards.length, 0);

        await new Promise((resolve) => setTimeout(resolve, 65));
        assert.equal(lateNotification.sentCards.length, 1);
        assert.equal(lateNotification.patchedCards.length, 1);
        assert.equal(lateNotification.patchedCards[0]?.messageId, lateNotification.sentCards[0]?.assignedMessageId);
        assert.match(JSON.stringify(lateNotification.patchedCards[0]?.payload), /等待超时/);
        assert.equal(boundInputs.length, 1);
        assert.equal(boundInputs[0]?.messageId, lateNotification.sentCards[0]?.assignedMessageId);
        assert.equal(boundInputs[0]?.chatType, 'group');
        assert.equal(boundInputs[0]?.rootId, 'om_trigger_late');
    } finally {
        lateCoordinator.stop();
    }

    // 2. Allowlist, allowedChatIds, and collaborator role checks block unauthorized/collaborator operators
    const authNotification = new FakePermissionNotification();
    const authCoordinator = new FeishuPermissionCoordinator({
        notification: authNotification,
        allowedChatIds: ['oc_auth'],
        allowedUserIds: ['u_owner'],
        approvalTimeoutMs: 5000,
    });
    authCoordinator.start();

    try {
        const decisionPromise = authCoordinator.createHandler({
            bugId: toBugId(463951),
            replyTarget: { messageId: 'om_auth_1', chatId: 'oc_auth' },
        })(makePermissionContext({ toolCallId: 'tc-auth' }));
        await new Promise((resolve) => setTimeout(resolve, 10));

        const allowValue = extractButtonValues(authNotification.sentCards[0]!.payload).find(
            (b) => b['decision'] === 'allow_once',
        );
        assert.ok(allowValue);

        const deniedResp = await authNotification.triggerAction({
            chatId: 'oc_auth',
            userId: 'u_stranger',
            openId: 'ou_stranger',
            actionTag: 'button',
            actionValue: allowValue,
            raw: {},
        });
        assert.match(String((deniedResp?.['toast'] as { content?: string })?.content), /无权限/);
        assert.equal(authCoordinator.pendingCount, 1);

        const collabDeniedResp = await authNotification.triggerAction({
            chatId: 'oc_auth',
            userId: 'u_owner',
            senderRole: 'collaborator',
            actionTag: 'button',
            actionValue: allowValue,
            raw: {},
        });
        assert.match(
            String((collabDeniedResp?.['toast'] as { content?: string })?.content),
            /仅群项目管理员/,
        );
        assert.equal(authCoordinator.pendingCount, 1);

        const wrongChatDeniedResp = await authNotification.triggerAction({
            chatId: 'oc_other_chat',
            userId: 'u_owner',
            senderRole: 'owner',
            actionTag: 'button',
            actionValue: allowValue,
            raw: {},
        });
        assert.match(String((wrongChatDeniedResp?.['toast'] as { content?: string })?.content), /无权限/);
        assert.equal(authCoordinator.pendingCount, 1);

        await authNotification.triggerAction({
            chatId: 'oc_auth',
            userId: 'u_owner',
            senderRole: 'owner',
            actionTag: 'button',
            actionValue: allowValue,
            raw: {},
        });
        assert.equal(await decisionPromise, 'allow_once');
        assert.equal(authCoordinator.pendingCount, 0);
    } finally {
        authCoordinator.stop();
    }
});
