import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { type AgentCapabilities, type InitializeResponse, type PromptResult } from '@bugrca/client';
import {
    CardBuilder,
    type CardActionEvent,
    type CardActionHandler,
    type FeishuCardPayload,
    type FeishuCardV2Payload,
    type MessageEvent,
    type MessageHandler,
    type ReceiverTarget,
    type SendMessageResult,
} from '@bugrca/shared';
import { execGit, resolveRef } from '@bugrca/client';
import { toBugId, type ZenTaoBugListItem } from '@bugrca/client';
import {
    BugSessionStore,
    SessionManager,
    extractFinalResponseFromPromptResult,
    formatMarkdownForFeishuCardV2,
    splitReportForCollapsiblePanel,
    stripDetailSeparator,
    stripReportFileHeader,
    type SessionAgentClient,
    type SessionZenTaoClient,
} from '@bugrca/client';
import {
    FeishuRouter,
    buildBugCard,
    buildBugListCard,
    buildCardReportPresentation,
    buildFormatErrorCard,
    buildHelpCard,
    buildSingleBugStatusCard,
    buildZenTaoBugUrl,
    formatBugCardHeaderTitle,
    formatLocalTimestamp,
    hasBotMention,
    parseGroupCommand,
    stripBotMentions,
    truncateCardMarkdown,
    type FeishuNotificationAdapter,
} from '@bugrca/client';

const TEST_BOT_OPEN_ID = 'ou_bot_test';

function makeMessageEvent(overrides: Partial<MessageEvent> = {}): MessageEvent {
    const base: MessageEvent = {
        messageId: 'om_msg_1',
        chatId: 'oc_group_1',
        chatType: 'group',
        messageType: 'text',
        content: JSON.stringify({ text: overrides.text ?? '' }),
        raw: {},
        ...overrides,
    };
    return base;
}

function makeBotMessage(overrides: Partial<MessageEvent> = {}): MessageEvent {
    const cmdText = overrides.text ?? '';
    const text = cmdText.length > 0 ? `@_user_1 ${cmdText}` : '@_user_1';
    return makeMessageEvent({
        botOpenId: TEST_BOT_OPEN_ID,
        mentions: [{ key: '@_user_1', openId: TEST_BOT_OPEN_ID, name: 'BugRCA' }],
        ...overrides,
        text,
        content: JSON.stringify({ text }),
    });
}

test('parseGroupCommand enforces group mention addressing, slash-free grammar, mention preservation, and reply routing', () => {
    // 1. p2p messages are ignored by group router parser
    const p2pRes = parseGroupCommand(
        makeBotMessage({ chatType: 'p2p', text: '59888 analysis' }),
    );
    assert.deepEqual(p2pRes, { kind: 'ignored', reason: 'non_group' });

    // 2. Unmentioned group chatter and colleague-only @mentions are ignored silently
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: '59888 analysis' }), { botOpenId: TEST_BOT_OPEN_ID }),
        { kind: 'ignored', reason: 'not_addressed' },
    );
    assert.deepEqual(
        parseGroupCommand(
            makeMessageEvent({
                text: '@_user_1 59888 analysis',
                mentions: [{ key: '@_user_1', openId: 'ou_colleague', name: 'Alice' }],
            }),
            { botOpenId: TEST_BOT_OPEN_ID },
        ),
        { kind: 'ignored', reason: 'not_addressed' },
    );
    assert.deepEqual(
        parseGroupCommand(
            makeMessageEvent({
                text: '@_user_1 help',
                mentions: [{ key: '@_user_1', openId: 'ou_bot_like_name', name: 'BugRCA' }],
            }),
        ),
        { kind: 'ignored', reason: 'not_addressed' },
    );

    // 3. stripBotMentions removes only bot placeholder and avoids @_user_1 vs @_user_10 prefix corruption
    const strippedMixed = stripBotMentions(
        makeMessageEvent({
            text: '@_user_1 member add @_user_10 @_user_2',
            mentions: [
                { key: '@_user_1', openId: TEST_BOT_OPEN_ID, name: 'BugRCA' },
                { key: '@_user_10', openId: 'ou_colleague_10', name: 'Bob' },
                { key: '@_user_2', openId: 'ou_colleague_2', name: 'Carol' },
            ],
        }),
        TEST_BOT_OPEN_ID,
    );
    assert.equal(strippedMixed.botMentioned, true);
    assert.equal(strippedMixed.text, 'member add @_user_10 @_user_2');
    assert.equal(strippedMixed.nonBotMentions.length, 2);
    assert.equal(
        hasBotMention(makeMessageEvent({ mentions: [{ key: '@_user_1', openId: TEST_BOT_OPEN_ID }] }), TEST_BOT_OPEN_ID),
        true,
    );

    // 4. Non-text and empty @bot behavior
    assert.deepEqual(
        parseGroupCommand(makeBotMessage({ messageType: 'image', text: '' })),
        { kind: 'invalid', reason: 'non_text' },
    );
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: '' })), {
        kind: 'help',
        rawText: '',
    });

    // 5. Slash prefixes and unrecognized top-level @bot input yield help fallback reasons
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: '/help' })), {
        kind: 'invalid',
        reason: 'slash_command_disallowed',
        rawText: '/help',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: '/59888 analysis' })), {
        kind: 'invalid',
        reason: 'slash_command_disallowed',
        rawText: '/59888 analysis',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'analysis' })), {
        kind: 'invalid',
        reason: 'unknown_command',
        rawText: 'analysis',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: '59888abc' })), {
        kind: 'invalid',
        reason: 'unknown_command',
        rawText: '59888abc',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: '0 analysis' })), {
        kind: 'invalid',
        reason: 'invalid_bug_id',
        rawText: '0 analysis',
    });

    // 6. Bare @bot <bugId> rejected with missing_action + bugId context
    const bare = parseGroupCommand(makeBotMessage({ text: '59888   ' }));
    assert.equal(bare.kind, 'invalid');
    if (bare.kind !== 'invalid') throw new Error('expected invalid');
    assert.equal(bare.reason, 'missing_action');
    assert.equal(bare.bugId, 59888);

    // 7. Slash-free bug action commands
    for (const alias of ['analysis', 'ANALYSE', 'Analyze']) {
        const parsed = parseGroupCommand(makeBotMessage({ text: `59888  ${alias} ` }));
        assert.equal(parsed.kind, 'analysis');
        if (parsed.kind === 'analysis') {
            assert.equal(parsed.bugId, 59888);
        }
    }
    assert.equal(parseGroupCommand(makeBotMessage({ text: '59888 FORCE' })).kind, 'force');
    assert.equal(parseGroupCommand(makeBotMessage({ text: '59888 close' })).kind, 'close');
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: '59888 STATUS ' })), {
        kind: 'bug_status',
        bugId: toBugId(59888),
        rawText: '59888 STATUS',
    });

    // 8. Global help, status, list, id, claim, member
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: ' HELP ' })), {
        kind: 'help',
        rawText: 'HELP',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: ' id ' })), {
        kind: 'chat_id',
        rawText: 'id',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'claim tok-2use' })), {
        kind: 'claim',
        token: 'tok-2use',
        rawText: 'claim tok-2use',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'claim' })), {
        kind: 'invalid',
        reason: 'missing_claim_token',
        rawText: 'claim',
    });
    assert.deepEqual(
        parseGroupCommand(
            makeMessageEvent({
                botOpenId: TEST_BOT_OPEN_ID,
                mentions: [
                    { key: '@_user_1', openId: TEST_BOT_OPEN_ID, name: 'BugRCA' },
                    { key: '@_user_2', openId: 'ou_colleague_1', name: 'Alice' },
                ],
                text: '@_user_1 member add @_user_2',
            }),
        ),
        {
            kind: 'member',
            action: 'add',
            targetMentions: [{ key: '@_user_2', openId: 'ou_colleague_1', name: 'Alice' }],
            targetIdentifiers: [],
            rawText: 'member add @_user_2',
        },
    );
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'member list' })), {
        kind: 'member',
        action: 'list',
        targetMentions: [],
        targetIdentifiers: [],
        rawText: 'member list',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'member add' })), {
        kind: 'invalid',
        reason: 'missing_member_target',
        rawText: 'member add',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'status' })), {
        kind: 'list',
        rawText: 'status',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'list' })), {
        kind: 'list',
        rawText: 'list',
    });
    for (const filter of ['active', 'FAILED', 'Closed', 'all'] as const) {
        assert.deepEqual(parseGroupCommand(makeBotMessage({ text: `list ${filter}` })), {
            kind: 'list',
            filter: filter.toLowerCase() as 'active' | 'failed' | 'closed' | 'all',
            rawText: `list ${filter}`,
        });
    }
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'status active' })), {
        kind: 'list',
        filter: 'active',
        rawText: 'status active',
    });
    assert.deepEqual(parseGroupCommand(makeBotMessage({ text: 'list unknown_filter' })), {
        kind: 'invalid',
        reason: 'invalid_list_filter',
        invalidFilter: 'unknown_filter',
        rawText: 'list unknown_filter',
    });

    // 9. Multi-word prompts starting with command words route as prompts
    const multiWordStatusPrompt = parseGroupCommand(
        makeBotMessage({ text: '59888 status code is -1' }),
    );
    assert.equal(multiWordStatusPrompt.kind, 'prompt');
    if (multiWordStatusPrompt.kind === 'prompt') {
        assert.equal(multiWordStatusPrompt.prompt, 'status code is -1');
    }
    const multiWord = parseGroupCommand(
        makeBotMessage({ text: '59888 close button fails to save\nLine 2' }),
    );
    assert.equal(multiWord.kind, 'prompt');
    if (multiWord.kind === 'prompt') {
        assert.equal(multiWord.bugId, 59888);
        assert.equal(multiWord.prompt, 'close button fails to save\nLine 2');
    }

    // 10. Bound quote-reply context (without and with @bot):
    // Plain text (including `/var/log/...` or `status` or `500 error`) routes as prompt,
    // bare `analysis`/`force`/`close` execute actions, and explicit `@bot <cmd>` keeps priority.
    const boundBugId = toBugId(59888);
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: 'status' }), { boundBugId }),
        { kind: 'prompt', bugId: boundBugId, prompt: 'status', rawText: 'status' },
    );
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: '/var/log/app.log stacktrace' }), { boundBugId }),
        {
            kind: 'prompt',
            bugId: boundBugId,
            prompt: '/var/log/app.log stacktrace',
            rawText: '/var/log/app.log stacktrace',
        },
    );
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: '500 Internal Server Error' }), { boundBugId }),
        {
            kind: 'prompt',
            bugId: boundBugId,
            prompt: '500 Internal Server Error',
            rawText: '500 Internal Server Error',
        },
    );
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: 'close 为什么没生效？' }), { boundBugId }),
        {
            kind: 'prompt',
            bugId: boundBugId,
            prompt: 'close 为什么没生效？',
            rawText: 'close 为什么没生效？',
        },
    );
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: 'close' }), { boundBugId }),
        { kind: 'close', bugId: boundBugId, rawText: 'close' },
    );
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: 'FORCE' }), { boundBugId }),
        { kind: 'force', bugId: boundBugId, rawText: 'FORCE' },
    );
    assert.deepEqual(
        parseGroupCommand(makeMessageEvent({ text: 'analysis' }), { boundBugId }),
        { kind: 'analysis', bugId: boundBugId, rawText: 'analysis' },
    );
    assert.deepEqual(
        parseGroupCommand(makeBotMessage({ text: 'status' }), { boundBugId }),
        { kind: 'list', rawText: 'status' },
    );
    assert.deepEqual(
        parseGroupCommand(makeBotMessage({ text: 'help' }), { boundBugId }),
        { kind: 'help', rawText: 'help' },
    );
    assert.deepEqual(
        parseGroupCommand(makeBotMessage({ text: '12345 查另一个单' }), { boundBugId }),
        {
            kind: 'prompt',
            bugId: toBugId(12345),
            prompt: '查另一个单',
            rawText: '12345 查另一个单',
        },
    );
    assert.deepEqual(
        parseGroupCommand(makeBotMessage({ text: '/var/log/err.log' }), { boundBugId }),
        {
            kind: 'prompt',
            bugId: boundBugId,
            prompt: '/var/log/err.log',
            rawText: '/var/log/err.log',
        },
    );
});

test('cardFormatter builds Card JSON 2.0 Bug cards, truncates oversized bodies, and formats local timestamps', () => {
    const truncated = truncateCardMarkdown('a'.repeat(500), 180, '/tmp/wt/BugLog/59888');
    assert.equal(truncated.truncated, true);
    assert.ok(truncated.text.length <= 180);
    assert.match(truncated.text, /BugLog/);

    assert.equal(buildZenTaoBugUrl('https://zd.bicv.com/', 463845), 'https://zd.bicv.com/bug-view-463845.html');
    assert.equal(buildZenTaoBugUrl(undefined, 463845), undefined);

    assert.equal(formatBugCardHeaderTitle(59888, '  [Radio]\n Can not play  '), '#59888 [Radio] Can not play');
    assert.equal(formatBugCardHeaderTitle(59888), 'Bug #59888');
    assert.ok(formatBugCardHeaderTitle(59888, '长标题'.repeat(60)).length <= 90);

    const sampleIso = '2026-12-17T11:37:45.000Z';
    const d = new Date(sampleIso);
    const pad = (n: number): string => String(n).padStart(2, '0');
    const expectedMinute = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const expectedSecond = `${expectedMinute}:${pad(d.getSeconds())}`;
    assert.equal(formatLocalTimestamp(sampleIso), expectedMinute);
    assert.equal(formatLocalTimestamp(sampleIso, true), expectedSecond);

    const payload = buildBugCard(() => new CardBuilder(), {
        bugId: 59888,
        color: 'green',
        bugTitle: '[Radio] Can not play',
        bugUrl: 'https://zd.bicv.com/bug-view-59888.html',
        markdown: 'Root cause identified.',
    }).build();

    assert.equal(payload.schema, '2.0');
    assert.equal(payload.header?.title.content, '#59888 [Radio] Can not play');
    assert.equal(payload.header?.template, 'green');
    assert.equal(payload.header?.icon?.token, 'bug_outlined');
    assert.equal(payload.header?.icon?.color, 'green');
    assert.equal(payload.config?.width_mode, 'fill');

    // Long bug titles truncate cleanly to single-line 38-char budget
    const longTitleCard = buildBugCard(() => new CardBuilder(), {
        bugId: 59888,
        bugTitle: '这是一个非常长的禅道缺陷标题用来验证飞书卡片头部会自动截断为单行显示',
        markdown: 'Body',
    }).build();
    assert.ok((longTitleCard.header?.title.content.length ?? 0) <= 38);
    assert.ok(longTitleCard.header?.title.content.endsWith('...'));
    assert.equal(payload.card_link?.url, 'https://zd.bicv.com/bug-view-59888.html');
    assert.equal(payload.body.elements.length, 1);
    assert.deepEqual(payload.body.elements[0], {
        tag: 'markdown',
        content: 'Root cause identified.',
    });
    const fullCardJson = JSON.stringify(payload);
    assert.doesNotMatch(fullCardJson, /"wide_screen_mode"/);
    assert.doesNotMatch(fullCardJson, /"tag":"note"/);
    assert.doesNotMatch(fullCardJson, /"tag":"action"/);
    assert.doesNotMatch(fullCardJson, /在禅道中打开/);

    const collapsibleBugCard = buildBugCard(() => new CardBuilder(), {
        bugId: 463845,
        color: 'green',
        bugTitle: 'Radio no audio',
        markdown: '芯片未返回 CTS 握手超时。',
        collapsiblePanel: {
            title: '查看详细报告',
            markdown: '## 关键证据\n- SPI timeout',
            expanded: false,
        },
    }).build();
    assertCollapsiblePanelsValid(collapsibleBugCard);

    const missingActionCard = buildFormatErrorCard(() => new CardBuilder(), {
        kind: 'invalid',
        reason: 'missing_action',
        bugId: toBugId(59888),
    }).build();
    assert.equal(missingActionCard.header?.title.content, 'Bug #59888');
    assert.equal(missingActionCard.header?.template, 'orange');
    assert.equal(missingActionCard.config?.width_mode, 'default');

    const unknownCmdCard = buildFormatErrorCard(() => new CardBuilder(), {
        kind: 'invalid',
        reason: 'unknown_command',
    }).build();
    assert.equal(unknownCmdCard.header?.title.content, 'BugRCA 群聊指令说明');
    assert.equal(unknownCmdCard.header?.template, 'wathet');
    assert.equal(unknownCmdCard.config?.width_mode, 'default');
    assert.match(JSON.stringify(unknownCmdCard.body.elements), /@机器人 status/);
    assert.match(JSON.stringify(unknownCmdCard.body.elements), /@机器人 bugid status/);
    assert.doesNotMatch(JSON.stringify(unknownCmdCard), /<bugId>|<问题>|<你的问题>|\/bugid|`/);

    const badFilterCard = buildFormatErrorCard(() => new CardBuilder(), {
        kind: 'invalid',
        reason: 'invalid_list_filter',
        invalidFilter: '`bad`',
    }).build();
    assert.equal(badFilterCard.header?.title.content, 'BugRCA 群聊指令说明');
    assert.equal(badFilterCard.header?.template, 'orange');
    assert.match(JSON.stringify(badFilterCard.body.elements), /不支持的列表筛选参数：bad/);
    assert.match(JSON.stringify(badFilterCard.body.elements), /@机器人 bugid status/);
    assert.doesNotMatch(JSON.stringify(badFilterCard), /`/);

    const ownerHelpCard = buildHelpCard(() => new CardBuilder(), { role: 'owner' }).build();
    assert.equal(ownerHelpCard.header?.title.content, 'BugRCA 群聊指令说明');
    const ownerHelpJson = JSON.stringify(ownerHelpCard);
    assert.match(ownerHelpJson, /@机器人 status\*\* 或 \*\*@机器人 list/);
    assert.match(ownerHelpJson, /@机器人 bugid analysis/);
    assert.match(ownerHelpJson, /@机器人 member add/);
    assert.doesNotMatch(ownerHelpJson, /<bugId>|<你的问题>|\/bugid|`/);

    const collabHelpCard = buildHelpCard(() => new CardBuilder(), { role: 'collaborator' }).build();
    assert.equal(collabHelpCard.header?.title.content, 'BugRCA 群聊指令说明（协作者）');
    const collabHelpJson = JSON.stringify(collabHelpCard);
    assert.match(collabHelpJson, /@机器人 status\*\* 或 \*\*@机器人 list/);
    assert.match(collabHelpJson, /@机器人 bugid status/);
    assert.match(collabHelpJson, /@机器人 bugid 你的问题/);
    assert.doesNotMatch(collabHelpJson, /@机器人 bugid analysis|@机器人 bugid force|@机器人 bugid close|@机器人 member|`/);

    const listCard = buildBugListCard(() => new CardBuilder(), {
        zenTaoTotalCount: 25,
        zenTaoWarning: 'timeout',
        counts: {
            pendingTracker: 1,
            analyzing: 1,
            active: 2,
            force: 0,
            failed: 1,
            closed: 3,
            forceClosed: 1,
        },
        sections: [
            {
                heading: '禅道指派中',
                entries: Array.from({ length: 12 }, (_, idx) => ({
                    bugId: toBugId(60000 + idx),
                    title: `Audio \`fail\` case ${idx + 1} with long description`,
                    url: `https://zd.bicv.com/bug-view-${60000 + idx}.html`,
                    inZenTaoAssigned: true,
                    zentaoStatus: 'active',
                    localStatus: idx === 0 ? 'analyzing' : 'active',
                    assignedTo: 'alice',
                    updatedAt: idx === 0 ? sampleIso : undefined,
                })),
            },
        ],
        maxMarkdownLength: 520,
    }).build();
    assert.equal(listCard.header?.title.content, 'Bug 状态列表');
    assert.equal(listCard.header?.template, 'orange');
    assert.equal(listCard.config?.width_mode, 'fill');
    assert.equal(listCard.body.elements[0]?.tag, 'column_set');
    const listJson = JSON.stringify(listCard);
    assert.match(listJson, /<text_tag color='blue'>分析中<\/text_tag>/);
    assert.match(listJson, /实时拉取禅道失败/);
    assert.match(listJson, /已省略其余 \d+ 项/);
    assert.ok(listJson.includes(expectedMinute));
    assert.doesNotMatch(listJson, /`/);

    const singleCard = buildSingleBugStatusCard(() => new CardBuilder(), {
        bugId: 463845,
        color: 'green',
        bugTitle: '`Radio` Mute',
        bugUrl: 'https://zd.bicv.com/bug-view-463845.html',
        fields: [{ label: '本地会话', value: 'active' }],
        detailLines: ['- 报告状态：已完成 (`end_turn`)'],
    }).build();
    assert.equal(singleCard.header?.title.content, '#463845 Radio Mute');
    assert.equal(singleCard.card_link?.url, 'https://zd.bicv.com/bug-view-463845.html');
    assert.doesNotMatch(JSON.stringify(singleCard), /`/);
});

function assertCollapsiblePanelsValid(payload: FeishuCardV2Payload): void {
    const paddingRe = /^(?:\d+px|\d+px \d+px \d+px \d+px)$/;
    for (const element of payload.body.elements) {
        if (element.tag !== 'collapsible_panel') {
            continue;
        }
        const panel = element as {
            padding?: string;
            header?: { padding?: string };
        };
        assert.equal(panel.padding, '8px 12px 8px 12px');
        assert.match(panel.padding ?? '', paddingRe);
        assert.equal(panel.header?.padding, '4px 8px 4px 8px');
        assert.match(panel.header?.padding ?? '', paddingRe);
        for (const raw of [panel.padding!, panel.header!.padding!]) {
            for (const token of raw.split(' ')) {
                const px = Number.parseInt(token.slice(0, -2), 10);
                assert.ok(px >= 0 && px <= 28, `panel padding out of range: ${raw}`);
            }
        }
    }
}

interface RecordedReply {
    messageId: string;
    assignedMessageId: string;
    payload: FeishuCardV2Payload;
}

class FakeNotificationAdapter implements FeishuNotificationAdapter {
    private readonly handlers = new Set<MessageHandler>();
    private readonly cardActionHandlers = new Set<CardActionHandler>();
    public readonly replies: RecordedReply[] = [];
    public readonly patchedCards: Array<{ messageId: string; payload: FeishuCardV2Payload }> = [];
    public failPatch = false;
    private seq = 0;

    onMessage(handler: MessageHandler): () => void {
        this.handlers.add(handler);
        return () => {
            this.handlers.delete(handler);
        };
    }

    onCardAction(handler: CardActionHandler): () => void {
        this.cardActionHandlers.add(handler);
        return () => {
            this.cardActionHandlers.delete(handler);
        };
    }

    createCard(): CardBuilder {
        return new CardBuilder();
    }

    async replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<SendMessageResult> {
        const payload = (
            card instanceof CardBuilder
                ? card.build()
                : typeof card === 'string'
                  ? JSON.parse(card)
                  : card
        ) as FeishuCardV2Payload;
        const assignedMessageId = `om_reply_${++this.seq}`;
        this.replies.push({ messageId, assignedMessageId, payload });
        return { messageId: assignedMessageId };
    }

    async patchCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<void> {
        if (this.failPatch) {
            throw new Error('patchCard unavailable');
        }
        const payload = (
            card instanceof CardBuilder
                ? card.build()
                : typeof card === 'string'
                  ? JSON.parse(card)
                  : card
        ) as FeishuCardV2Payload;
        this.patchedCards.push({ messageId, payload });
    }

    async sendCard(
        target: ReceiverTarget | undefined,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ): Promise<SendMessageResult> {
        return this.replyCard(target ? `${target.type}:${target.id}` : 'default', card);
    }

    async emit(event: MessageEvent): Promise<void> {
        for (const handler of this.handlers) {
            await handler(event);
        }
    }

    async emitCardAction(event: CardActionEvent): Promise<Record<string, unknown> | undefined> {
        for (const handler of this.cardActionHandlers) {
            const res = await handler(event);
            if (res) {
                return res;
            }
        }
        return undefined;
    }

    repliesFor(messageId: string): RecordedReply[] {
        return this.replies.filter((r) => r.messageId === messageId);
    }
}

async function initTempRepo(baseDir: string): Promise<string> {
    const repoDir = path.join(baseDir, 'repo');
    await mkdir(repoDir, { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: repoDir });
    await execGit(['config', 'user.name', 'BugRCA Test'], { cwd: repoDir });
    await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
    await writeFile(path.join(repoDir, 'README.md'), 'root\n', 'utf8');
    await execGit(['add', 'README.md'], { cwd: repoDir });
    await execGit(['commit', '-m', 'init'], { cwd: repoDir });
    return await realpath(repoDir);
}

function makeFakeInitializeResponse(capabilities: AgentCapabilities): InitializeResponse {
    return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'mock-agent', version: '1.0.0' },
        agentCapabilities: capabilities,
    };
}

function makePromptResult(sessionId: string, text: string): PromptResult {
    return {
        sessionId,
        stopReason: 'end_turn',
        text,
        thoughts: '',
        updates: [],
        response: { stopReason: 'end_turn' },
    };
}

function cardText(payload: FeishuCardV2Payload): string {
    return JSON.stringify(payload.body.elements);
}

test('FeishuRouter routes analysis, force, close, chat, terminal pre-checks, and abort suppression end-to-end', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-router-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const bugStatuses = new Map<number, 'active' | 'resolved' | 'closed'>([
            [59001, 'resolved'],
            [59002, 'active'],
            [59003, 'active'],
            [59004, 'active'],
        ]);
        let pollerList: ZenTaoBugListItem[] = [];
        let failNextAgentFor59004 = true;

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => pollerList,
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `ZenTao Bug ${bugId}`,
                    status: bugStatuses.get(bugId) ?? 'active',
                    steps: 'Repro steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        let started59003!: () => void;
        const bug59003Started = new Promise<void>((resolve) => {
            started59003 = resolve;
        });

        let seq = 0;
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: `acp-${++seq}`,
                    prompt: async (input, opts) => {
                        const text = typeof input === 'string' ? input : JSON.stringify(input);
                        if (text.includes('#59003')) {
                            started59003();
                            await new Promise<void>((_resolve, reject) => {
                                opts?.signal?.addEventListener(
                                    'abort',
                                    () => reject(new Error('aborted by close')),
                                    { once: true },
                                );
                            });
                        }
                        if (text.includes('#59004') && failNextAgentFor59004) {
                            failNextAgentFor59004 = false;
                            throw new Error('transient agent crash');
                        }
                        const reportText = `Initial RCA summary for ${text.includes('#59002') ? '59002' : 'bug'}`;
                        const reportMatch = /Report output file: (.+)/.exec(text);
                        if (reportMatch?.[1]) {
                            await writeFile(reportMatch[1].trim(), reportText, 'utf8');
                        }
                        return makePromptResult(`acp-${seq}`, reportText);
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (input) => {
                        const prompt = String(input);
                        if (prompt.includes('LONG_OUTPUT')) {
                            return makePromptResult(sessionId, 'X'.repeat(500));
                        }
                        return makePromptResult(sessionId, `Agent answer to: ${prompt}`);
                    },
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentaoBaseUrl: 'https://zd.example.com',
            maxCardMarkdownLength: 200,
        });
        router.start();

        try {
            // 1. p2p and unmentioned/colleague-only group messages are ignored; unknown @bot message receives help card
            await notification.emit(
                makeBotMessage({ messageId: 'm_p2p', chatType: 'p2p', text: '59002 analysis' }),
            );
            assert.equal(notification.repliesFor('m_p2p').length, 0);

            await notification.emit(
                makeMessageEvent({ messageId: 'm_chatter', text: '59002 analysis' }),
            );
            assert.equal(notification.repliesFor('m_chatter').length, 0);

            await notification.emit(
                makeMessageEvent({
                    messageId: 'm_colleague_only',
                    botOpenId: TEST_BOT_OPEN_ID,
                    mentions: [{ key: '@_user_1', openId: 'ou_colleague', name: 'Bob' }],
                    text: '@_user_1 59002 analysis',
                }),
            );
            assert.equal(notification.repliesFor('m_colleague_only').length, 0);

            await notification.emit(
                makeBotMessage({ messageId: 'm_bad', text: 'hello without bugid' }),
            );
            assert.equal(notification.repliesFor('m_bad').length, 1);
            assert.equal(
                notification.repliesFor('m_bad')[0]?.payload.header?.title.content,
                'BugRCA 群聊指令说明',
            );
            assert.match(
                cardText(notification.repliesFor('m_bad')[0]!.payload),
                /@机器人 bugid status/,
            );

            // 2. Cold terminal ZenTao bug (59001 resolved) -> grey skipped card, no DB row
            await notification.emit(
                makeBotMessage({ messageId: 'm_59001_ana', text: '59001 analysis' }),
            );
            await router.waitForIdle();
            const r59001 = notification.repliesFor('m_59001_ana');
            assert.equal(r59001.length, 2);
            assert.equal(r59001[1]?.payload.header?.title.content, '#59001 ZenTao Bug 59001');
            assert.equal(r59001[1]?.payload.header?.template, 'grey');
            assert.equal(r59001[1]?.payload.header?.text_tag_list?.[0]?.text.content, '已跳过');
            assert.equal(r59001[1]?.payload.card_link?.url, 'https://zd.example.com/bug-view-59001.html');
            assert.match(cardText(r59001[1]!.payload), /resolved/);
            assert.doesNotMatch(cardText(r59001[1]!.payload), /"禅道状态"/);
            assert.equal(store.getSession(59001), undefined);

            // 3. Cold active bug (59002) -> immediate progress card + clean Card 2.0 completion card
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_ana', text: '59002 analysis' }),
            );
            assert.equal(notification.repliesFor('m_59002_ana')[0]?.payload.header?.template, 'wathet');
            await router.waitForIdle();
            const r59002 = notification.repliesFor('m_59002_ana');
            assert.equal(r59002.length, 2);
            assert.equal(r59002[1]?.payload.header?.title.content, '#59002 ZenTao Bug 59002');
            assert.equal(r59002[1]?.payload.header?.template, 'green');
            assert.equal(r59002[1]?.payload.header?.text_tag_list?.[0]?.text.content, '分析完成');
            assert.equal(
                r59002[1]?.payload.card_link?.url,
                'https://zd.example.com/bug-view-59002.html',
            );
            assert.doesNotMatch(cardText(r59002[1]!.payload), /ZenTao Bug 59002|会话状态|禅道状态|\bactive\b/);
            assert.equal(store.getSession(59002)?.status, 'active');

            // 4. Repeat analysis on active -> green already-analyzed card
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_ana2', text: '59002 analyse' }),
            );
            assert.equal(notification.repliesFor('m_59002_ana2')[0]?.payload.header?.template, 'green');
            assert.match(cardText(notification.repliesFor('m_59002_ana2')[0]!.payload), /已完成分析/);

            // 5. Chat prompt (normal follow-up Q&A omits footer tutorial, long output collapses cleanly)
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_chat', text: '59002 close button fails' }),
            );
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_long', text: '59002 LONG_OUTPUT' }),
            );
            await router.waitForIdle();
            const chatPayload = notification.repliesFor('m_59002_chat')[0]!.payload;
            assert.equal(chatPayload.header?.title.content, '#59002 ZenTao Bug 59002');
            assert.equal(chatPayload.header?.text_tag_list, undefined);
            assert.match(
                cardText(chatPayload),
                /Agent answer to: close button fails/,
            );
            assert.doesNotMatch(cardText(chatPayload), /可继续发送|你的问题|会话状态|\bactive\b/);
            assert.match(cardText(notification.repliesFor('m_59002_long')[0]!.payload), /BugLog/);

            // 6. Promote active -> force in-place; poller preserves force even when ZenTao is closed
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_force', text: '59002 force' }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(59002)?.status, 'force');
            assert.equal(notification.repliesFor('m_59002_force')[0]?.payload.header?.template, 'green');
            assert.equal(
                notification.repliesFor('m_59002_force')[0]?.payload.header?.text_tag_list?.[0]?.text
                    .content,
                '已锁定',
            );

            bugStatuses.set(59002, 'closed');
            const syncDuringForce = await manager.syncWithZenTao();
            assert.deepEqual(syncDuringForce.closed, []);
            assert.equal(store.getSession(59002)?.status, 'force');

            // 7. Close -> force_closed; poller skips assigntome; analysis/chat refused
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_close', text: '59002 close' }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(59002)?.status, 'force_closed');
            assert.equal(notification.repliesFor('m_59002_close')[0]?.payload.header?.template, 'grey');

            pollerList = [{ id: toBugId(59002), title: 'ZenTao Bug 59002' }];
            const syncAfterClose = await manager.syncWithZenTao();
            assert.deepEqual(syncAfterClose.opened, []);
            assert.deepEqual(syncAfterClose.reopened, []);
            assert.equal(store.getSession(59002)?.status, 'force_closed');

            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_ana_closed', text: '59002 analysis' }),
            );
            assert.equal(
                notification.repliesFor('m_59002_ana_closed')[0]?.payload.header?.template,
                'grey',
            );
            const closedCard = notification.repliesFor('m_59002_ana_closed')[0]!.payload;
            assert.ok(
                closedCard.body.elements.some((el) => el.tag === 'collapsible_panel'),
                'closed card should embed collapsible_panel for historical summary',
            );
            assertCollapsiblePanelsValid(closedCard);
            for (const reply of notification.replies) {
                assertCollapsiblePanelsValid(reply.payload);
            }
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_chat_closed', text: '59002 hello?' }),
            );
            assert.equal(
                notification.repliesFor('m_59002_chat_closed')[0]?.payload.header?.template,
                'grey',
            );

            // 8. Force reopen force_closed bug even while ZenTao is closed -> status becomes force
            await notification.emit(
                makeBotMessage({ messageId: 'm_59002_force_reopen', text: '59002 force' }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(59002)?.status, 'force');
            assert.equal(
                notification.repliesFor('m_59002_force_reopen')[1]?.payload.header?.template,
                'green',
            );

            // 9. Analyzing state: analysis warns, force rejects red, prompt waits, close aborts cleanly without failure card
            await notification.emit(
                makeBotMessage({ messageId: 'm_59003_ana', text: '59003 analysis' }),
            );
            await bug59003Started;

            await notification.emit(
                makeBotMessage({ messageId: 'm_59003_ana2', text: '59003 analysis' }),
            );
            assert.equal(notification.repliesFor('m_59003_ana2')[0]?.payload.header?.template, 'wathet');

            await notification.emit(
                makeBotMessage({ messageId: 'm_59003_force', text: '59003 force' }),
            );
            assert.equal(notification.repliesFor('m_59003_force')[0]?.payload.header?.template, 'red');

            await notification.emit(
                makeBotMessage({ messageId: 'm_59003_chat', text: '59003 what now?' }),
            );
            assert.equal(notification.repliesFor('m_59003_chat')[0]?.payload.header?.template, 'wathet');

            await notification.emit(
                makeBotMessage({ messageId: 'm_59003_close', text: '59003 close' }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(59003)?.status, 'force_closed');
            assert.equal(await resolveRef(repoDir, 'rca/bug-59003'), undefined);
            // Initial progress card only (no spurious red failure card after close abort)
            assert.equal(notification.repliesFor('m_59003_ana').length, 1);
            assert.equal(notification.repliesFor('m_59003_close')[0]?.payload.header?.template, 'grey');

            // 10. Unknown bug close & chat without DB mutation
            await notification.emit(
                makeBotMessage({ messageId: 'm_59999_close', text: '59999 close' }),
            );
            await notification.emit(
                makeBotMessage({ messageId: 'm_59999_chat', text: '59999 why?' }),
            );
            await router.waitForIdle();
            assert.equal(notification.repliesFor('m_59999_close')[0]?.payload.header?.template, 'grey');
            assert.equal(notification.repliesFor('m_59999_chat')[0]?.payload.header?.template, 'orange');
            assert.equal(store.getSession(59999), undefined);

            // 11. Failed session guidance + retry via analysis
            await notification.emit(
                makeBotMessage({ messageId: 'm_59004_fail', text: '59004 analysis' }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(59004)?.status, 'failed');
            assert.equal(notification.repliesFor('m_59004_fail')[1]?.payload.header?.template, 'red');

            await notification.emit(
                makeBotMessage({ messageId: 'm_59004_chat', text: '59004 retry?' }),
            );
            assert.equal(notification.repliesFor('m_59004_chat')[0]?.payload.header?.template, 'orange');

            await notification.emit(
                makeBotMessage({ messageId: 'm_59004_retry', text: '59004 analysis' }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(59004)?.status, 'active');
            assert.equal(notification.repliesFor('m_59004_retry')[1]?.payload.header?.template, 'green');
        } finally {
            router.stop();
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter surfaces cancelled stopReason warnings and isolates card delivery errors from analysis failure cards', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-edge-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `ZenTao Bug ${bugId}`,
                    status: 'active',
                    steps: 'Steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-cancel-1',
                    prompt: async () => ({
                        sessionId: 'acp-cancel-1',
                        stopReason: 'cancelled',
                        text: 'Partial opening output',
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'cancelled' },
                    }),
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => ({
                        sessionId,
                        stopReason: 'cancelled',
                        text: '',
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'cancelled' },
                    }),
                }),
                close: async () => undefined,
            }),
        });

        let remaining59102CardFailures = 2;
        const backgroundErrors: unknown[] = [];
        const notification = new FakeNotificationAdapter();
        const origReplyCard = notification.replyCard.bind(notification);
        notification.replyCard = async (messageId, card) => {
            if (
                (messageId === 'm_59102_ana' || messageId === 'chat_id:oc_group_1') &&
                remaining59102CardFailures > 0
            ) {
                const serialized = JSON.stringify(
                    card instanceof CardBuilder ? card.build() : card,
                );
                if (!serialized.includes('已收到分析指令')) {
                    remaining59102CardFailures -= 1;
                    throw new Error('socket hang up');
                }
            }
            return origReplyCard(messageId, card);
        };

        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentaoBaseUrl: 'https://zd.example.com',
            onBackgroundError: (err) => {
                backgroundErrors.push(err);
            },
        });
        router.start();

        try {
            // 1. Cancelled stopReason renders orange note + continue button on initial open and follow-up chat
            await notification.emit(
                makeBotMessage({ messageId: 'm_59101_ana', text: '59101 analysis' }),
            );
            await router.waitForIdle();
            const r59101 = notification.repliesFor('m_59101_ana');
            assert.equal(r59101.length, 2);
            assert.equal(r59101[1]?.payload.header?.template, 'orange');
            assert.equal(r59101[1]?.payload.header?.text_tag_list?.[0]?.text.content, '已中断');
            assert.match(cardText(r59101[1]!.payload), /Partial opening output/);
            assert.match(cardText(r59101[1]!.payload), /"text_size":"notation"/);
            assert.doesNotMatch(cardText(r59101[1]!.payload), /"tag":"note"/);
            assert.match(cardText(r59101[1]!.payload), /继续分析/);
            assert.doesNotMatch(cardText(r59101[1]!.payload), /stopReason=cancelled/);

            await notification.emit(
                makeBotMessage({ messageId: 'm_59101_chat', text: '59101 continue' }),
            );
            await router.waitForIdle();
            const chat59101 = notification.repliesFor('m_59101_chat');
            assert.equal(chat59101.length, 1);
            assert.equal(chat59101[0]?.payload.header?.template, 'orange');
            assert.equal(chat59101[0]?.payload.header?.text_tag_list?.[0]?.text.content, '已中断');
            assert.match(cardText(chat59101[0]!.payload), /输出正文前被中断/);
            assert.match(cardText(chat59101[0]!.payload), /继续回答/);
            assert.doesNotMatch(cardText(chat59101[0]!.payload), /stopReason=cancelled/);

            // 2. Reply failure after openSession succeeds does NOT trigger a bogus red "分析失败" card
            await notification.emit(
                makeBotMessage({ messageId: 'm_59102_ana', text: '59102 analysis' }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(59102)?.status, 'active');
            assert.equal(notification.repliesFor('m_59102_ana').length, 1);
            assert.equal(backgroundErrors.length, 1);
        } finally {
            router.stop();
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

function extractCardButtons(
    payload: FeishuCardV2Payload,
): Array<{ text: string; value?: Record<string, unknown> }> {
    const out: Array<{ text: string; value?: Record<string, unknown> }> = [];
    const visit = (el: Record<string, unknown>): void => {
        if (el['tag'] === 'button') {
            const textObj = el['text'] as { content?: string } | undefined;
            const behaviors = Array.isArray(el['behaviors'])
                ? (el['behaviors'] as Array<{ type?: string; value?: Record<string, unknown> }>)
                : [];
            const callback = behaviors.find((b) => b.type === 'callback');
            out.push({
                text: textObj?.content ?? '',
                ...(callback?.value !== undefined && { value: callback.value }),
            });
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

test('FeishuRouter persists report.md, embeds Card 2.0 collapsible_panel details, and continues interrupted turns on button click', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-toggle-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const longDetailedReport = [
            '## 核心结论',
            'SPI 总线超时导致收音机模块初始化失败。',
            '',
            '<!-- detail -->',
            '',
            '## 详细排查过程',
            ...Array.from({ length: 12 }, (_, idx) => `${idx + 1}. 日志时间点 00:0${idx}: 检查 spi_bridge 状态异常细节`),
            '',
            '## 修复建议',
            '调整 digital_module.cpp 初始化超时与重试顺序。',
        ].join('\n');

        let turnIndex = 0;
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `Radio Bug ${bugId}`,
                    status: 'active',
                    steps: 'Steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-toggle-1',
                    prompt: async () => ({
                        sessionId: 'acp-toggle-1',
                        stopReason: 'cancelled',
                        text: 'Partial interrupted lead-in',
                        thoughts: '',
                        updates: [],
                        response: { stopReason: 'cancelled' },
                    }),
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => {
                        turnIndex += 1;
                        if (turnIndex === 1) {
                            const dir = store.getSession(59201)?.bugLogDir;
                            if (dir) {
                                await writeFile(
                                    path.join(dir, 'report.md'),
                                    longDetailedReport,
                                    'utf8',
                                );
                            }
                            return makePromptResult(sessionId, '已写入完整报告。');
                        }
                        return makePromptResult(sessionId, 'Follow-up short answer');
                    },
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentaoBaseUrl: 'https://zd.example.com',
        });
        router.start();

        try {
            // 1. Open interrupted session -> card includes "继续分析" button
            await notification.emit(
                makeBotMessage({ messageId: 'm_59201_ana', text: '59201 analysis' }),
            );
            await router.waitForIdle();

            const openReplies = notification.repliesFor('m_59201_ana');
            assert.equal(openReplies.length, 2);
            const interruptedCard = openReplies[1]!.payload;
            const continueBtn = extractCardButtons(interruptedCard).find((b) =>
                b.text.includes('继续分析'),
            );
            assert.ok(continueBtn?.value);

            // 2. Click "继续分析" -> updates card & runs follow-up turn producing Card 2.0 native collapsible_panel
            const continueResp = await notification.emitCardAction({
                messageId: 'om_reply_open_2',
                chatId: 'oc_group_1',
                actionTag: 'button',
                actionValue: continueBtn.value,
                raw: {},
            });
            assert.match(
                JSON.stringify(continueResp?.['card']),
                /正在后台继续分析/,
            );
            await router.waitForIdle();

            const contReplies = notification.repliesFor('om_reply_open_2');
            assert.equal(contReplies.length, 1);
            const completedCard = contReplies[0]!.payload;
            assert.equal(completedCard.schema, '2.0');
            assert.equal(completedCard.header?.title.content, '#59201 Radio Bug 59201');
            assert.equal(completedCard.header?.text_tag_list, undefined);
            assert.equal(
                completedCard.card_link?.url,
                'https://zd.example.com/bug-view-59201.html',
            );
            const topMarkdown = completedCard.body.elements[0] as { tag: string; content: string };
            assert.equal(topMarkdown.tag, 'markdown');
            assert.equal(
                topMarkdown.content,
                '## 核心结论\nSPI 总线超时导致收音机模块初始化失败。',
            );
            assert.doesNotMatch(topMarkdown.content, /<!-- detail -->|详细排查过程|展开查看/);
            assert.doesNotMatch(cardText(completedCard), /会话状态|\bactive\b|点击下方按钮/);

            const panel = completedCard.body.elements.find(
                (el) => el.tag === 'collapsible_panel',
            ) as
                | {
                      tag: string;
                      expanded: boolean;
                      header: { title: { content: string } };
                      elements: Array<{ tag: string; content?: string }>;
                  }
                | undefined;
            assert.ok(panel);
            assert.equal(panel.expanded, false);
            assert.match(panel.header.title.content, /查看详细报告/);
            assert.match(JSON.stringify(panel.elements), /调整 digital_module\.cpp/);
            assert.match(JSON.stringify(panel.elements), /## 详细排查过程/);
            assert.equal(extractCardButtons(completedCard).length, 0);
            assertCollapsiblePanelsValid(completedCard);

            // 3. Verify report.md created by completed resumed report (no partial snippet or 追问记录)
            const session = store.getSession(59201);
            assert.ok(session?.bugLogDir);
            assert.equal(session.initialStopReason, 'end_turn');
            const reportContent = await readFile(path.join(session.bugLogDir, 'report.md'), 'utf8');
            assert.match(reportContent, /## 核心结论/);
            assert.doesNotMatch(reportContent, /Partial interrupted lead-in/);
            assert.doesNotMatch(reportContent, /追问记录/);
            assert.match(reportContent, /调整 digital_module\.cpp/);

            // 4. Legacy 1.0 report toggle callback degrades gracefully with informational toast
            const legacyToggleResp = await notification.emitCardAction({
                messageId: 'om_reply_legacy',
                chatId: 'oc_group_1',
                actionTag: 'button',
                actionValue: { kind: 'bugrca_report_toggle', bugId: 59201, expanded: true },
                raw: {},
            });
            assert.match(
                String((legacyToggleResp?.['toast'] as { content?: string })?.content),
                /原生展开/,
            );
        } finally {
            router.stop();
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('explicit detailSeparator splitting, Feishu Card V2 formatting, and report.md header handling', async () => {
    const templatedReport = [
        '## 结论摘要',
        '`digital_module.cpp` 等待 CTS 超时导致初始化失败。',
        '',
        '<!-- detail -->',
        '',
        '## 关键证据',
        '### 日志证据',
        '| 文件 | 关键字 | 说明 |',
        '| :--- | :--- | :--- |',
        '| `20250618-004404.log` | `Timeout to wait first CTS` | 模块打开失败 |',
        '```cpp',
        'int ret = wait_first_cts();',
        '```',
        '',
        '## 修复建议',
        '1. **优先修复点：** 调整上电延时并增加状态检查。',
    ].join('\n');

    const presentation = buildCardReportPresentation(templatedReport);
    assert.equal(presentation.collapsible, true);
    assert.match(presentation.leadMarkdown, /`digital_module\.cpp`/);
    assert.doesNotMatch(presentation.leadMarkdown, /<!-- detail -->/);
    assert.doesNotMatch(presentation.leadMarkdown, /关键证据/);
    assert.ok(presentation.detailMarkdown);
    assert.match(presentation.detailMarkdown, /^## 关键证据/m);
    assert.match(presentation.detailMarkdown, /^### 日志证据/m);
    assert.match(presentation.detailMarkdown, /```cpp\nint ret = wait_first_cts\(\);\n```/);

    // Card 2.0 Markdown converter preserves headings, paired inline code, and fenced blocks while converting tables & rules
    const formattedV2 = formatMarkdownForFeishuCardV2(stripDetailSeparator(templatedReport));
    assert.match(formattedV2, /^## 关键证据/m);
    assert.match(formattedV2, /^### 日志证据/m);
    assert.doesNotMatch(formattedV2, /\| :--- \|/);
    assert.match(formattedV2, /\*\*`20250618-004404\.log`\*\*/);
    assert.match(formattedV2, /```cpp\nint ret = wait_first_cts\(\);\n```/);
    assert.doesNotMatch(formatMarkdownForFeishuCardV2('结论摘要\n---\n详情'), /^---$/m);

    // stripReportFileHeader strips legacy auto-generated header cleanly when reading older reports
    const legacyOnDisk = [
        '# Bug #463845 RCA 分析报告',
        '',
        '- **标题：** 收音机无法收听频道',
        '- **生成时间：** 2026-12-29 12:00:00',
        '- **分析状态：** 已完成',
        '',
        stripDetailSeparator(templatedReport),
        '',
    ].join('\n');
    const reloadedBody = stripReportFileHeader(legacyOnDisk);
    assert.ok(reloadedBody.startsWith('## 结论摘要'));
    assert.doesNotMatch(reloadedBody, /^# Bug #463845 RCA 分析报告/m);
});

test('FeishuRouter ignores p2p targets and proactively delivers expandable poller cards to configured defaultChatId', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-poller-feishu-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const longPollerReport = [
            '## 结论摘要',
            '- **问题归因：** `fm_tuner.cpp` 状态机未复位。',
            '- **触发机制：** 切台并发触发旧回调覆盖新状态。',
            '',
            '<!-- detail -->',
            '',
            '## 关键证据',
            '- `20250618-001200.log:88`：出现 `FM state mismatch`。',
            '',
            '## 修复建议',
            '1. 在 `fm_tuner.cpp:handleCallback` 增加请求序号校验。',
        ].join('\n');

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [{ id: toBugId(480101), title: 'Poller Push Bug', status: 'active' }],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: 'Poller Push Bug',
                    status: 'active',
                    steps: 'Steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-poller-1',
                    prompt: async () => makePromptResult('acp-poller-1', longPollerReport),
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentaoBaseUrl: 'https://zd.example.com',
            defaultChatId: 'oc_group_poller',
        });
        router.start();

        try {
            // 1. Router ignores p2p messages completely and NEVER learns p2p default targets
            await notification.emit(
                makeMessageEvent({
                    messageId: 'm_dm_seed',
                    chatId: 'oc_dm_seed',
                    chatType: 'p2p',
                    text: 'hello',
                    sender: { userId: 'u_yxx', openId: 'ou_yxx' },
                }),
            );
            assert.equal(store.getDefaultFeishuTarget(), undefined);

            // 2. Background poller finishes openSession and notifies FeishuRouter -> pushes to group chatId and binds chatType='group'
            const syncRes = await manager.syncWithZenTao({
                onOpenResult: (outcome) => router.notifyPollerOpenResult(outcome),
                onOpenError: (info) => router.notifyPollerOpenError(info),
                onClosed: (info) => router.notifyPollerClosed(info),
            });
            assert.deepEqual(syncRes.opened, [toBugId(480101)]);

            const sentProactive = notification.repliesFor('chat_id:oc_group_poller');
            assert.equal(sentProactive.length, 1);
            const pollerMsgId = sentProactive[0]!.assignedMessageId;
            assert.equal(store.findFeishuBinding({ messageId: pollerMsgId })?.chatType, 'group');
            const pollerCard = sentProactive[0]!.payload;
            assert.equal(pollerCard.schema, '2.0');
            assert.equal(pollerCard.header?.title.content, '#480101 Poller Push Bug');
            assert.equal(pollerCard.header?.text_tag_list, undefined);
            assert.equal(pollerCard.card_link?.url, 'https://zd.example.com/bug-view-480101.html');
            const pollerTop = pollerCard.body.elements[0] as { tag: string; content: string };
            assert.match(pollerTop.content, /fm_tuner\.cpp/);
            assert.doesNotMatch(pollerTop.content, /<!-- detail -->|handleCallback|点击下方按钮/);

            // Detailed report lives natively inside collapsible_panel without backend toggle button
            const pollerPanel = pollerCard.body.elements.find(
                (el) => el.tag === 'collapsible_panel',
            ) as { tag: string; expanded: boolean; elements: Array<Record<string, unknown>> } | undefined;
            assert.ok(pollerPanel);
            assert.equal(pollerPanel.expanded, false);
            assert.match(JSON.stringify(pollerPanel.elements), /handleCallback/);
            assert.equal(extractCardButtons(pollerCard).length, 0);
            assertCollapsiblePanelsValid(pollerCard);

            // 3. Error & closed notifications also route to chat_id:oc_group_poller with concise header tags
            await router.notifyPollerOpenError({
                bugId: toBugId(480102),
                title: 'Error Bug',
                errorMessage: 'timeout',
            });
            const session = store.getSession(toBugId(480101))!;
            await router.notifyPollerClosed({
                session,
                zentaoStatus: 'resolved',
                assignedTo: 'bob',
            });
            const replies = notification.repliesFor('chat_id:oc_group_poller');
            assert.equal(replies.length, 3);
            assert.equal(replies[1]!.payload.header?.text_tag_list?.[0]?.text.content, '失败');
            assert.match(cardText(replies[1]!.payload), /后台自动分析失败/);
            assert.equal(replies[2]!.payload.header?.text_tag_list?.[0]?.text.content, '已关闭');
            assert.match(cardText(replies[2]!.payload), /resolved/);
            assert.doesNotMatch(cardText(replies[2]!.payload), /"会话状态"/);
        } finally {
            router.stop();
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('deterministic post-tool extraction and explicit-marker or budget collapsible splitting', () => {
    const followUpFinal = extractFinalResponseFromPromptResult({
        stopReason: 'end_turn',
        text: "I'll inspect the file first.Now let me check git log.数字模块在 open() 超时后会关闭 fd，后续未判空直接 ioctl 触发 EBADF。",
        updates: [
            {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: "I'll inspect the file first." },
            },
            {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-1',
                title: 'Read file',
                kind: 'read',
                status: 'completed',
            },
            {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Now let me check git log.' },
            },
            {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-2',
                title: 'Git log',
                kind: 'execute',
                status: 'completed',
            },
            {
                sessionUpdate: 'agent_message_chunk',
                content: {
                    type: 'text',
                    text: '数字模块在 open() 超时后会关闭 fd，后续未判空直接 ioctl 触发 EBADF。',
                },
            },
        ],
    });
    assert.equal(
        followUpFinal,
        '数字模块在 open() 超时后会关闭 fd，后续未判空直接 ioctl 触发 EBADF。',
    );

    // Custom detailSeparator splits deterministically regardless of headings
    const customReport = [
        'Custom lead summary with `open()`.',
        '',
        '<!-- more -->',
        '',
        '### Evidence',
        '- Line 1',
    ].join('\n');
    const customPres = buildCardReportPresentation(customReport, '<!-- more -->');
    assert.equal(customPres.collapsible, true);
    assert.equal(customPres.leadMarkdown, 'Custom lead summary with `open()`.');
    assert.equal(customPres.detailMarkdown, '### Evidence\n- Line 1');

    // Long reply without explicit separator splits cleanly by character/line budget
    const unstructuredLong = [
        '第一段长文本解释了状态机切换逻辑。'.repeat(6),
        '',
        '第二段详细日志佐证：first CTS found 次数为 0。',
    ].join('\n');
    const unstructuredSplit = splitReportForCollapsiblePanel(unstructuredLong, {
        minCollapseChars: 80,
        minCollapseLines: 8,
        maxBriefChars: 60,
        maxBriefLines: 4,
    });
    assert.equal(unstructuredSplit.collapsible, true);
    assert.match(unstructuredSplit.panelTitle ?? '', /^查看剩余内容（约 \d+ 字）$/);
    assert.match(unstructuredSplit.detailMarkdown ?? '', /第二段详细日志佐证/);

    // Short text without separator stays uncollapsed
    const shortReply = '程序崩溃：SPI 首次 CTS 等待超时。';
    const shortPresentation = buildCardReportPresentation(shortReply);
    assert.equal(shortPresentation.collapsible, false);
    assert.equal(shortPresentation.leadMarkdown, shortReply);
});

test('Feishu Card 2.0 preserves paired inline code and fenced blocks, repairs broken fences, and keeps headers clean', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-cardv2-md-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        // Format-error and guidance templates remain free of backticks
        const formatErr = buildFormatErrorCard(() => new CardBuilder(), {
            kind: 'invalid',
            reason: 'missing_action',
            bugId: toBugId(59301),
        });
        assert.doesNotMatch(JSON.stringify(formatErr.build()), /`/);
        assert.doesNotMatch(
            truncateCardMarkdown('a'.repeat(400), 120, '/tmp/BugLog/59301/run1').text,
            /`/,
        );

        // Truncating inside an unclosed fenced block closes the fence safely before the suffix
        const longFenceText = `\`\`\`cpp\n${'int x = 1;\n'.repeat(30)}\`\`\``;
        const truncatedFence = truncateCardMarkdown(longFenceText, 160, '/tmp/BugLog/59301/run1');
        assert.equal(truncatedFence.truncated, true);
        assert.ok(truncatedFence.text.length <= 160);
        assert.match(truncatedFence.text, /\n```\n\n\.\.\./);

        // Card 2.0 formatter preserves paired inline code, removes unpaired backticks, and auto-closes trailing fences
        const repairedV2 = formatMarkdownForFeishuCardV2(
            [
                '### `init()` 流程',
                '检查 `open()` 返回值并忽略 `broken 尾巴。',
                '```log',
                'E dab-module: Timeout',
            ].join('\n'),
        );
        assert.match(repairedV2, /^### init\(\) 流程$/m);
        assert.match(repairedV2, /检查 `open\(\)` 返回值并忽略 broken 尾巴。/);
        assert.match(repairedV2, /```log\nE dab-module: Timeout\n```$/);

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            store,
            zentao: {
                getAllBugs: async () => [],
                getBugDetail: async (bugId) => ({
                    bug: {
                        id: bugId,
                        title: '`Radio` CTS Hang',
                        status: 'active',
                        steps: 'Steps',
                        assignedTo: 'alice',
                        files: {},
                    },
                    actions: [],
                }),
                downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
            },
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-cardv2-1',
                    prompt: async (input) => {
                        const reportText =
                            '## 结论摘要\n`digital_module.cpp:169` 未检查 `open()` 返回值导致 `EBADF`。';
                        const reportMatch = /Report output file: (.+)/.exec(String(input));
                        if (reportMatch?.[1]) {
                            await writeFile(reportMatch[1].trim(), reportText, 'utf8');
                        }
                        return makePromptResult('acp-cardv2-1', reportText);
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () =>
                        makePromptResult(
                            sessionId,
                            '### `open()` 详情\n在 `digital_module.cpp:190` 会调用 ```close(mFd)``` 并返回 -1。\n\n```cpp\nclose(mFd);\n```',
                        ),
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentaoBaseUrl: 'https://zd.example.com',
        });
        router.start();

        await notification.emit(
            makeBotMessage({ messageId: 'm_nobt_ana', text: '59301 analysis' }),
        );
        await router.waitForIdle();

        const openPayload = notification.repliesFor('m_nobt_ana')[1]!.payload;
        assert.equal(openPayload.header?.title.content, '#59301 Radio CTS Hang');
        assert.doesNotMatch(openPayload.header?.title.content ?? '', /`/);
        const openText = cardText(openPayload);
        assert.match(openText, /`digital_module\.cpp:169` 未检查 `open\(\)` 返回值导致 `EBADF`。/);

        await notification.emit(
            makeBotMessage({ messageId: 'm_nobt_q', text: '59301 open 做了什么？' }),
        );
        await router.waitForIdle();

        const qaText = cardText(notification.repliesFor('m_nobt_q')[0]!.payload);
        assert.match(qaText, /### open\(\) 详情/);
        assert.match(qaText, /在 `digital_module\.cpp:190` 会调用 `close\(mFd\)` 并返回 -1。/);
        assert.match(qaText, /```cpp\\nclose\(mFd\);\\n```/);

        await notification.emit(
            makeBotMessage({ messageId: 'm_nobt_close', text: '59301 close' }),
        );
        await router.waitForIdle();
        const closeText = cardText(notification.repliesFor('m_nobt_close')[0]!.payload);
        assert.match(closeText, /`digital_module\.cpp:169` 未检查 `open\(\)`/);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter handles @bot help, status, list [filter], and <bugId> status with live ZenTao merge and fallback', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-status-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const reportBugDir = path.join(tmpRoot, 'buglog-61001');
        await mkdir(reportBugDir, { recursive: true });
        await writeFile(path.join(reportBugDir, 'report.md'), '## 结论摘要\n已完成结论。\n', 'utf8');

        store.claimForOpen({
            bugId: 61001,
            title: 'Active radio bug',
            triggerSource: 'feishu',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-61001',
            worktreePath: '/tmp/wt/bug-61001',
        });
        store.updateProvisionedDetails(61001, {
            zentaoStatus: 'active',
            assignedTo: 'alice',
            bugLogDir: reportBugDir,
        });
        store.markActive(61001, {
            agentSessionId: 'acp-61001',
            status: 'active',
            summary: '## 结论摘要\n已完成结论。',
            initialStopReason: 'end_turn',
        });

        store.claimForOpen({
            bugId: 61002,
            title: 'Failed boot bug',
            triggerSource: 'poller',
            trackAssigntome: true,
            provider: 'opencode',
            branchName: 'rca/bug-61002',
            worktreePath: '/tmp/wt/bug-61002',
        });
        store.markFailed(61002, { errorMessage: 'socket hang up', clearWorkspacePaths: true });

        store.claimForOpen({
            bugId: 61003,
            title: 'Closed old bug',
            triggerSource: 'feishu',
            trackAssigntome: false,
            provider: 'opencode',
            branchName: 'rca/bug-61003',
            worktreePath: '/tmp/wt/bug-61003',
        });
        store.markClosed(61003, { status: 'closed', zentaoStatus: 'closed' });

        let agentInvocations = 0;
        let failZenTao = false;
        const manager: ConstructorParameters<typeof FeishuRouter>[0]['sessionManager'] = {
            openSession: async () => {
                agentInvocations += 1;
                throw new Error('openSession should not be called by status query');
            },
            forceOpenSession: async () => {
                agentInvocations += 1;
                throw new Error('forceOpenSession should not be called by status query');
            },
            promptSession: async () => {
                agentInvocations += 1;
                throw new Error('promptSession should not be called by status query');
            },
            forceCloseSession: async () => {
                agentInvocations += 1;
                throw new Error('forceCloseSession should not be called by status query');
            },
        };

        const zentao = {
            getAllBugs: async (): Promise<ZenTaoBugListItem[]> => {
                if (failZenTao) {
                    throw new Error('ZenTao 502 Bad Gateway');
                }
                return [
                    {
                        id: toBugId(61001),
                        title: 'Active radio bug (live)',
                        status: 'active',
                        assignedTo: 'alice',
                    },
                    {
                        id: toBugId(61004),
                        title: 'Brand new unassigned local bug',
                        status: 'active',
                        assignedTo: 'alice',
                    },
                ];
            },
            getBugDetail: async (bugId: ReturnType<typeof toBugId>) => {
                if (failZenTao) {
                    throw new Error('ZenTao unreachable');
                }
                if (bugId === 999999) {
                    throw new Error('Bug 999999 not found');
                }
                return {
                    bug: {
                        id: bugId,
                        title: bugId === 61004 ? 'Brand new unassigned local bug' : `Live title ${bugId}`,
                        status: bugId === 61001 ? 'resolved' : 'active',
                        steps: 'Steps',
                        assignedTo: 'bob',
                        files: {},
                    },
                    actions: [],
                };
            },
        };

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentao,
            zentaoBaseUrl: 'https://zd.example.com',
        });
        router.start();

        // 1. @bot help
        await notification.emit(makeBotMessage({ messageId: 'm_help', text: 'help' }));
        const helpCard = notification.repliesFor('m_help')[0]!.payload;
        assert.equal(helpCard.header?.title.content, 'BugRCA 群聊指令说明');
        assert.doesNotMatch(JSON.stringify(helpCard), /`/);

        // 2. @bot status merges live ZenTao + local sessions
        await notification.emit(makeBotMessage({ messageId: 'm_status', text: 'status' }));
        await router.waitForIdle();
        const statusCard = notification.repliesFor('m_status')[0]!.payload;
        assert.equal(statusCard.body.elements[0]?.tag, 'column_set');
        const statusText = cardText(statusCard);
        assert.match(statusText, /禅道指派/);
        assert.match(statusText, /#61001/);
        assert.match(statusText, /待启动.*#61004/);
        assert.match(statusText, /失败.*#61002/);
        assert.doesNotMatch(statusText, /#61003/);
        assert.doesNotMatch(JSON.stringify(statusCard), /`/);

        // 3. @bot list closed & @bot list bad filter
        await notification.emit(makeBotMessage({ messageId: 'm_list_closed', text: 'list closed' }));
        await notification.emit(makeBotMessage({ messageId: 'm_list_bad', text: 'list bogus' }));
        await router.waitForIdle();
        const closedText = cardText(notification.repliesFor('m_list_closed')[0]!.payload);
        assert.match(closedText, /#61003/);
        assert.doesNotMatch(closedText, /#61001/);
        assert.equal(
            notification.repliesFor('m_list_bad')[0]!.payload.header?.title.content,
            'BugRCA 群聊指令说明',
        );
        assert.match(
            cardText(notification.repliesFor('m_list_bad')[0]!.payload),
            /不支持的列表筛选参数：bogus/,
        );

        // 4. Single bug status: merged existing + report.md readiness, tracker-only bug, missing bug
        await notification.emit(makeBotMessage({ messageId: 'm_61001', text: '61001 status' }));
        await notification.emit(makeBotMessage({ messageId: 'm_61004', text: '61004 status' }));
        await notification.emit(makeBotMessage({ messageId: 'm_999999', text: '999999 status' }));
        await router.waitForIdle();

        const card61001 = notification.repliesFor('m_61001')[0]!.payload;
        const text61001 = cardText(card61001);
        assert.equal(card61001.header?.title.content, '#61001 Live title 61001');
        assert.equal(card61001.card_link?.url, 'https://zd.example.com/bug-view-61001.html');
        assert.match(text61001, /\*\*禅道状态\*\*\\nresolved/);
        assert.match(text61001, /\*\*本地会话\*\*\\nactive/);
        assert.match(text61001, /\*\*指派人\*\*\\nbob/);
        assert.match(text61001, /\*\*报告状态\*\*\\n已完成/);
        assert.match(text61001, /rca\/bug-61001/);
        const session61001 = store.getSession(61001)!;
        assert.ok(text61001.includes(formatLocalTimestamp(session61001.updatedAt, true)));
        assert.doesNotMatch(JSON.stringify(card61001), /`/);

        const text61004 = cardText(notification.repliesFor('m_61004')[0]!.payload);
        assert.match(text61004, /本地尚未创建分析会话/);
        assert.match(text61004, /@机器人 61004 analysis/);

        const text999999 = cardText(notification.repliesFor('m_999999')[0]!.payload);
        assert.match(text999999, /未找到 Bug #999999/);
        assert.match(text999999, /Bug 999999 not found/);

        // 5. Graceful degradation when ZenTao fails
        failZenTao = true;
        await notification.emit(makeBotMessage({ messageId: 'm_degrade_list', text: 'list' }));
        await notification.emit(makeBotMessage({ messageId: 'm_degrade_bug', text: '61001 status' }));
        await router.waitForIdle();

        const degradeListCard = notification.repliesFor('m_degrade_list')[0]!.payload;
        assert.equal(degradeListCard.header?.template, 'orange');
        assert.equal(degradeListCard.header?.text_tag_list?.[0]?.text.content, '禅道离线');
        assert.match(cardText(degradeListCard), /ZenTao 502 Bad Gateway/);
        assert.match(cardText(degradeListCard), /#61001/);

        const degradeBugCard = notification.repliesFor('m_degrade_bug')[0]!.payload;
        assert.equal(degradeBugCard.header?.template, 'orange');
        assert.equal(degradeBugCard.header?.icon?.color, 'orange');
        assert.match(cardText(degradeBugCard), /ZenTao unreachable/);
        assert.match(cardText(degradeBugCard), /已完成/);

        // Read-only status queries must never invoke AI agent turns
        assert.equal(agentInvocations, 0);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter routes group quote-replies via bound context without repeating bugId or slash', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-quote-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');
        const seenPrompts: Array<{ sessionId: string; prompt: string }> = [];

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `Quoted Bug ${bugId}`,
                    status: 'active',
                    steps: 'Steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-quote-1',
                    prompt: async (input) => {
                        const reportText = '## 结论摘要\n首轮完成。';
                        const reportMatch = /Report output file: (.+)/.exec(String(input));
                        if (reportMatch?.[1]) {
                            await writeFile(reportMatch[1].trim(), reportText, 'utf8');
                        }
                        return makePromptResult('acp-quote-1', reportText);
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (input) => {
                        const text = typeof input === 'string' ? input : JSON.stringify(input);
                        seenPrompts.push({ sessionId, prompt: text });
                        return makePromptResult(sessionId, `追问答复: ${text}`);
                    },
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentao,
            zentaoBaseUrl: 'https://zd.example.com',
        });
        router.start();

        // Start session 62001 normally
        await notification.emit(
            makeBotMessage({ messageId: 'm_62001_ana', text: '62001 analysis' }),
        );
        await router.waitForIdle();

        // Send @bot status (global card) -> must not be bound
        await notification.emit(makeBotMessage({ messageId: 'm_global_status', text: 'status' }));
        await router.waitForIdle();
        assert.equal(store.findFeishuBinding({ messageId: 'm_global_status' }), undefined);

        // 1. Plain quote-reply targeting the BOT's outbound report card (not only user's inbound msg)
        const outboundCompletionCardId = notification.repliesFor('m_62001_ana')[1]!.assignedMessageId;
        const outboundProgressCardId = notification.repliesFor('m_62001_ana')[0]!.assignedMessageId;
        assert.equal(store.findByFeishuMessageId(outboundCompletionCardId)?.chatType, 'group');
        assert.equal(store.findByFeishuMessageId(outboundProgressCardId)?.chatType, 'group');
        assert.equal(notification.patchedCards.length, 1);
        assert.equal(notification.patchedCards[0]?.messageId, outboundProgressCardId);
        assert.equal(notification.patchedCards[0]?.payload.header?.template, 'green');
        assert.match(cardText(notification.patchedCards[0]!.payload), /分析已完成/);

        await notification.emit(
            makeMessageEvent({
                messageId: 'm_q1',
                parentId: outboundCompletionCardId,
                rootId: 'm_62001_ana',
                text: 'status',
            }),
        );
        await router.waitForIdle();
        assert.equal(seenPrompts.length, 1);
        assert.equal(seenPrompts[0]?.prompt, 'status');
        assert.match(cardText(notification.repliesFor('m_q1')[0]!.payload), /追问答复: status/);

        // 1b. Single-bug <id> status card is also bound so replying to it works; patchCard error degrades gracefully
        notification.failPatch = true;
        await notification.emit(makeBotMessage({ messageId: 'm_62001_status', text: '62001 status' }));
        await router.waitForIdle();
        const statusCardMsgId = notification.repliesFor('m_62001_status')[0]!.assignedMessageId;
        assert.equal(store.findByFeishuMessageId(statusCardMsgId)?.bugId, 62001);

        await notification.emit(
            makeMessageEvent({
                messageId: 'm_q_from_status',
                parentId: statusCardMsgId,
                text: '再查一下日志',
            }),
        );
        await router.waitForIdle();
        assert.equal(seenPrompts.length, 2);
        assert.equal(seenPrompts[1]?.prompt, '再查一下日志');

        // 1c. Cold analysis with failing patchCard still delivers final report card
        await notification.emit(makeBotMessage({ messageId: 'm_62002_ana', text: '62002 analysis' }));
        await router.waitForIdle();
        assert.equal(notification.repliesFor('m_62002_ana').length, 2);
        assert.equal(notification.repliesFor('m_62002_ana')[1]?.payload.header?.template, 'green');
        notification.failPatch = false;

        // 2. Leading slash path in bound reply (e.g. /var/log/app.log) routes cleanly as follow-up prompt
        await notification.emit(
            makeMessageEvent({
                messageId: 'm_q_path_prompt',
                parentId: 'm_62001_ana',
                text: '/var/log/app.log stacktrace',
            }),
        );
        await router.waitForIdle();
        assert.equal(seenPrompts.length, 3);
        assert.equal(seenPrompts[2]?.prompt, '/var/log/app.log stacktrace');

        // 3. Global @bot status inside a bound reply executes global list instead of prompt
        await notification.emit(
            makeBotMessage({
                messageId: 'm_q_global',
                parentId: 'm_62001_ana',
                text: 'status',
            }),
        );
        await router.waitForIdle();
        assert.equal(
            notification.repliesFor('m_q_global')[0]?.payload.header?.title.content,
            'Bug 状态列表',
        );

        // 4. Reply to unbound message without @bot is ignored silently; with @bot falls back to help card safely
        await notification.emit(
            makeMessageEvent({
                messageId: 'm_q_unbound_silent',
                parentId: 'm_global_status',
                text: '为什么报错？',
            }),
        );
        assert.equal(notification.repliesFor('m_q_unbound_silent').length, 0);
        await notification.emit(
            makeBotMessage({
                messageId: 'm_q_unbound',
                parentId: 'm_global_status',
                text: '为什么报错？',
            }),
        );
        assert.equal(
            notification.repliesFor('m_q_unbound')[0]?.payload.header?.title.content,
            'BugRCA 群聊指令说明',
        );

        // 5. Bare `close` in bound reply closes 62001
        await notification.emit(
            makeMessageEvent({
                messageId: 'm_q_close',
                parentId: 'm_62001_ana',
                text: 'close',
            }),
        );
        await router.waitForIdle();
        assert.equal(store.getSession(62001)?.status, 'force_closed');
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter handles close/force non-blockingly, enforces allowlist, and protects static default target', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-auth-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        let releaseAnalysis!: () => void;
        const analysisBlocker = new Promise<void>((resolve) => {
            releaseAnalysis = resolve;
        });
        let startedAnalysis!: () => void;
        const analysisStarted = new Promise<void>((resolve) => {
            startedAnalysis = resolve;
        });

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `Auth Bug ${bugId}`,
                    status: 'active',
                    steps: 'Steps',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-auth-1',
                    prompt: async () => {
                        startedAnalysis();
                        await analysisBlocker;
                        return {
                            sessionId: 'acp-auth-1',
                            stopReason: 'end_turn',
                            text: '## 结论摘要\n分析完成。',
                            thoughts: '',
                            updates: [],
                            response: { stopReason: 'end_turn' },
                        };
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, 'ok'),
                }),
                close: async () => {
                    await new Promise((resolve) => setTimeout(resolve, 60));
                },
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentao,
            defaultChatId: 'oc_group_1',
            allowedUserIds: ['u_owner'],
            allowedOpenIds: ['ou_trusted'],
        });
        router.start();

        // 1. Unauthorized sender cannot trigger commands, card actions, or overwrite default target
        await notification.emit(
            makeBotMessage({
                messageId: 'm_unauth_help',
                text: 'help',
                sender: { userId: 'u_stranger', openId: 'ou_stranger' },
            }),
        );
        await notification.emit(
            makeBotMessage({
                messageId: 'm_unauth_ana',
                text: '63001 analysis',
                sender: { userId: 'u_stranger', openId: 'ou_stranger' },
            }),
        );
        assert.equal(notification.replies.length, 0);
        assert.equal(store.getSession(63001), undefined);
        assert.equal(store.getDefaultFeishuTarget(), undefined);

        const deniedCardAction = await notification.emitCardAction({
            userId: 'u_stranger',
            openId: 'ou_stranger',
            actionTag: 'button',
            actionValue: { kind: 'bugrca_continue', bugId: 63001 },
            raw: {},
        });
        assert.match(String((deniedCardAction?.['toast'] as { content?: string })?.content), /无权限/);

        // 2. Authorized sender works, and static defaultChatId protects store default target from overwrite
        await notification.emit(
            makeBotMessage({
                messageId: 'm_auth_ana',
                text: '63001 analysis',
                sender: { openId: 'ou_trusted' },
            }),
        );
        await analysisStarted;
        assert.equal(store.getDefaultFeishuTarget(), undefined);

        // 3. `close` returns without awaiting slow agent teardown (non-blocking)
        let closeEmittedReturned = false;
        const closeEmitPromise = notification
            .emit(
                makeBotMessage({
                    messageId: 'm_auth_close',
                    text: '63001 close',
                    sender: { userId: 'u_owner' },
                }),
            )
            .then(() => {
                closeEmittedReturned = true;
            });
        await closeEmitPromise;
        assert.equal(closeEmittedReturned, true);
        assert.equal(notification.repliesFor('m_auth_close').length, 0);

        releaseAnalysis();
        await router.waitForIdle();
        assert.equal(store.getSession(63001)?.status, 'force_closed');
        assert.equal(notification.repliesFor('m_auth_close')[0]?.payload.header?.template, 'grey');
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter in-flight progress card supports quote-reply close and terminal skip cleans memory without DB residue', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-inflight-close-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        let releaseGetBugDetail!: () => void;
        let detailAborted = false;
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId, opts) => {
                if (Number(bugId) === 64002) {
                    return {
                        bug: {
                            id: bugId,
                            title: 'Terminal closed bug',
                            status: 'closed',
                            steps: 'repro',
                            files: {},
                        },
                        actions: [],
                    };
                }
                return await new Promise((resolve, reject) => {
                    const onAbort = () => {
                        detailAborted = true;
                        reject(new Error('zentao detail aborted'));
                    };
                    if (opts?.signal?.aborted) {
                        onAbort();
                        return;
                    }
                    opts?.signal?.addEventListener('abort', onAbort, { once: true });
                    releaseGetBugDetail = () => {
                        resolve({
                            bug: {
                                id: bugId,
                                title: 'Delayed bug',
                                status: 'active',
                                steps: 'repro',
                                files: {},
                            },
                            actions: [],
                        });
                    };
                });
            },
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir: path.join(tmpRoot, 'worktrees'),
            workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: () => {
                throw new Error('should not start agent');
            },
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentao,
        });
        router.start();

        // 1. Trigger analysis (stalls in getBugDetail before claimForOpen) -> immediately quote progress card with close
        await notification.emit(
            makeBotMessage({ messageId: 'm_inflight_ana', text: '64001 analysis' }),
        );
        const progressReply = notification.repliesFor('m_inflight_ana')[0];
        assert.ok(progressReply);

        await notification.emit(
            makeMessageEvent({
                messageId: 'm_quote_close',
                parentId: progressReply.assignedMessageId,
                rootId: 'm_inflight_ana',
                text: 'close',
            }),
        );
        await router.waitForIdle();
        assert.equal(detailAborted, true);
        const closeReply = notification.repliesFor('m_quote_close')[0];
        assert.ok(closeReply);
        assert.doesNotMatch(cardText(closeReply.payload), /缺少 Bug 编号/);
        assert.match(cardText(closeReply.payload), /中止|打断|关闭|64001/);
        void releaseGetBugDetail;

        // 2. Terminal skip leaves zero DB bindings and cleans pending in-memory map
        await notification.emit(
            makeBotMessage({ messageId: 'm_term_ana', text: '64002 analysis' }),
        );
        await router.waitForIdle();
        const termProgress = notification.repliesFor('m_term_ana')[0];
        assert.ok(termProgress);
        assert.equal(store.getSession(64002), undefined);
        assert.deepEqual(store.listFeishuBindingsByBugId(64002), []);

        await notification.emit(
            makeBotMessage({
                messageId: 'm_quote_after_term',
                parentId: termProgress.assignedMessageId,
                rootId: 'm_term_ana',
                text: 'close',
            }),
        );
        await router.waitForIdle();
        const afterTermReply = notification.repliesFor('m_quote_after_term')[0];
        assert.ok(afterTermReply);
        assert.equal(afterTermReply.payload.header?.title.content, 'BugRCA 群聊指令说明');
        assert.match(cardText(afterTermReply.payload), /单条 Bug 操作与追问/);
        assert.match(cardText(afterTermReply.payload), /群聊列表与群管理/);
        assert.doesNotMatch(cardText(afterTermReply.payload), /64002/);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter separates interrupted follow-up Q&A resume from initial RCA report resume', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-followup-resume-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const seenPrompts: string[] = [];
        let turnCount = 0;

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: 'Follow-up interruption bug',
                    status: 'active',
                    steps: 'repro',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir: path.join(tmpRoot, 'worktrees'),
            workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-fup-1',
                    prompt: async (input) => {
                        turnCount += 1;
                        const promptText = String(input);
                        seenPrompts.push(promptText);
                        const reportText =
                            '## 结论摘要\n初始根因结论已确定。\n\n## 触发链路与代码位置\n- `foo.ts:10`';
                        const reportMatch = /Report output file: (.+)/.exec(promptText);
                        if (reportMatch?.[1]) {
                            await writeFile(reportMatch[1].trim(), reportText, 'utf8');
                        }
                        return {
                            sessionId: 'acp-fup-1',
                            stopReason: 'end_turn',
                            text: reportText,
                            thoughts: '',
                            updates: [],
                            response: { stopReason: 'end_turn' },
                        };
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (input) => {
                        turnCount += 1;
                        seenPrompts.push(String(input));
                        if (turnCount === 2) {
                            return {
                                sessionId,
                                stopReason: 'max_tokens',
                                text: '锁是在 `releaseLock()` 中触发条件分支之前被提前释放的',
                                thoughts: '',
                                updates: [],
                                response: { stopReason: 'max_tokens' },
                            };
                        }
                        return {
                            sessionId,
                            stopReason: 'end_turn',
                            text: '补充完成：只有在超时分支返回前才会跳过清理逻辑。',
                            thoughts: '',
                            updates: [],
                            response: { stopReason: 'end_turn' },
                        };
                    },
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            promptTemplates: {
                resumeAnalysis: '请继续完成 #{{bugId}} 分析',
                resumeFollowup: '请继续回答 #{{bugId}} 的上一个追问问题',
            },
        });
        router.start();

        await notification.emit(makeBotMessage({ messageId: 'm_fup_open', text: '64101 analysis' }));
        await router.waitForIdle();
        const openedSession = store.getSession(64101);
        assert.ok(openedSession?.bugLogDir);
        const reportPath = path.join(openedSession.bugLogDir, 'report.md');
        const originalReport = await readFile(reportPath, 'utf8');
        const originalSummary = openedSession.summary;

        // Interrupt a follow-up question
        await notification.emit(
            makeBotMessage({ messageId: 'm_fup_ask', text: '64101 为什么锁没有正确释放？' }),
        );
        await router.waitForIdle();
        const fupReply = notification.repliesFor('m_fup_ask')[0]?.payload;
        assert.ok(fupReply);
        const buttons = extractCardButtons(fupReply);
        assert.equal(buttons.length, 1);
        assert.equal(buttons[0]?.text, '继续回答');
        assert.equal(buttons[0]?.value?.['mode'], 'resume_followup');
        assert.doesNotMatch(cardText(fupReply), /继续分析/);

        // Click "继续回答"
        const contActionResp = await notification.emitCardAction({
            messageId: 'om_fup_card_1',
            chatId: 'oc_group_1',
            actionTag: 'button',
            actionValue: buttons[0]!.value,
            raw: {},
        });
        assert.match(JSON.stringify(contActionResp?.['card']), /正在后台继续回答/);
        await router.waitForIdle();

        assert.doesNotMatch(seenPrompts[2] ?? '', /完成 #64101 分析/);
        assert.match(seenPrompts[2] ?? '', /请继续回答 #64101 的上一个追问问题/);
        assert.equal(await readFile(reportPath, 'utf8'), originalReport);
        assert.equal(store.getSession(64101)?.summary, originalSummary);
        assert.match(
            cardText(notification.repliesFor('om_fup_card_1')[0]!.payload),
            /跳过清理逻辑/,
        );
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter falls back via sendCard on replyCard failure and sends error cards on list/status/close failures', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-fallback-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: 'Fallback delivery bug',
                    status: 'active',
                    steps: 'repro',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir: path.join(tmpRoot, 'worktrees'),
            workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentInfo: { name: 'mock', version: '1.0.0' },
                    agentCapabilities: { loadSession: true },
                }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-fb-1',
                    prompt: async () => makePromptResult('acp-fb-1', '## 结论摘要\n完成。'),
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async () => makePromptResult(sessionId, '直接回答结果。'),
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const origReplyCard = notification.replyCard.bind(notification);
        notification.replyCard = async (messageId, card) => {
            if (messageId === 'm_fb_prompt') {
                throw new Error('replyCard transient failure');
            }
            return origReplyCard(messageId, card);
        };

        const router = new FeishuRouter({
            notification,
            sessionManager: {
                openSession: manager.openSession.bind(manager),
                forceOpenSession: manager.forceOpenSession.bind(manager),
                promptSession: manager.promptSession.bind(manager),
                forceCloseSession: async () => {
                    throw new Error('close boom');
                },
            },
            store: {
                getSession: store.getSession.bind(store),
                listSessions: () => {
                    throw new Error('list boom');
                },
                bindFeishuMessage: store.bindFeishuMessage.bind(store),
                findFeishuBinding: store.findFeishuBinding.bind(store),
                listFeishuBindingsByBugId: store.listFeishuBindingsByBugId.bind(store),
                saveDefaultFeishuTarget: store.saveDefaultFeishuTarget.bind(store),
                getDefaultFeishuTarget: store.getDefaultFeishuTarget.bind(store),
            },
        });
        router.start();

        await manager.openSession(64201);
        // 1. handlePromptCommand falls back to sendCard when replyCard fails
        await notification.emit(
            makeBotMessage({ messageId: 'm_fb_prompt', text: '64201 请说明详情' }),
        );
        await router.waitForIdle();
        const fallbackSent = notification.repliesFor('chat_id:oc_group_1');
        assert.equal(fallbackSent.length, 1);
        assert.match(cardText(fallbackSent[0]!.payload), /直接回答结果/);

        // 2. handleListCommand catches store error and replies with error card
        await notification.emit(makeBotMessage({ messageId: 'm_fb_list', text: 'list' }));
        await router.waitForIdle();
        const listErrCard = notification.repliesFor('m_fb_list')[0]?.payload;
        assert.ok(listErrCard);
        assert.equal(listErrCard.header?.template, 'red');
        assert.equal(listErrCard.header?.text_tag_list?.[0]?.text.content, '失败');
        assert.match(cardText(listErrCard), /list boom/);

        // 3. handleCloseCommand catches forceCloseSession error and replies with error card
        await notification.emit(makeBotMessage({ messageId: 'm_fb_close', text: '64201 close' }));
        await router.waitForIdle();
        const closeErrCard = notification.repliesFor('m_fb_close')[0]?.payload;
        assert.ok(closeErrCard);
        assert.equal(closeErrCard.header?.template, 'red');
        assert.equal(closeErrCard.header?.text_tag_list?.[0]?.text.content, '失败');
        assert.match(cardText(closeErrCard), /close boom/);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('extractFinalResponseFromPromptResult extracts strictly after the last tool event and falls back when empty', () => {
    const fullReportBody = [
        '## 结论摘要',
        'RadioHal 初始化阶段因 CTS 响应超时提前关闭了 SPI 描述符，后续 ioctl 未判空持续触发 EBADF。',
        '',
        '## 触发链路与代码位置',
        '- `digital_module.cpp:169`：首次等待 CTS 超时后关闭句柄。',
    ].join('\n');

    // 1. Text emitted after the last tool event is returned verbatim
    const extractedReport = extractFinalResponseFromPromptResult({
        stopReason: 'end_turn',
        text: `让我先分析一下日志。\n${fullReportBody}`,
        updates: [
            {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '让我先分析一下日志。' },
            },
            {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-r-1',
                title: 'Read bug log',
                kind: 'read',
                status: 'completed',
            },
            {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: fullReportBody },
            },
        ],
    });
    assert.equal(extractedReport, fullReportBody);

    // 2. Trailing tool_call_update with no subsequent text falls back safely to promptResult.text.trim()
    const trailingUpdateFallback = extractFinalResponseFromPromptResult({
        stopReason: 'end_turn',
        text: `  ${fullReportBody}  `,
        updates: [
            {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: fullReportBody },
            },
            {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-f-1',
                status: 'completed',
            },
        ],
    });
    assert.equal(trailingUpdateFallback, fullReportBody);
});

test('FeishuRouter enforces group owner vs collaborator roles, allowedChatIds, and slash-free help fallback', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-roles-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [{ id: toBugId(65001), title: 'Role bug', status: 'active' }],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: 'Role bug',
                    status: 'active',
                    steps: 'Steps',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const seenPrompts: string[] = [];
        let turn = 0;
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir: path.join(tmpRoot, 'worktrees'),
            workspaceFilePath: path.join(tmpRoot, 'bugs.code-workspace'),
            promptTimeoutMs: 60_000,
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-role-1',
                    prompt: async () => {
                        turn += 1;
                        return {
                            sessionId: 'acp-role-1',
                            stopReason: 'cancelled',
                            text: 'Partial owner analysis',
                            thoughts: '',
                            updates: [],
                            response: { stopReason: 'cancelled' },
                        };
                    },
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (input) => {
                        turn += 1;
                        seenPrompts.push(String(input));
                        return makePromptResult(sessionId, `collab-reply-${turn}`);
                    },
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentao,
            allowedChatIds: ['oc_group_1'],
            botOpenId: TEST_BOT_OPEN_ID,
        });
        router.start();

        try {
            // 1. Wrong chatId in allowedChatIds is rejected silently
            await notification.emit(
                makeBotMessage({
                    messageId: 'm_wrong_chat',
                    chatId: 'oc_other_group',
                    text: 'help',
                    senderRole: 'owner',
                }),
            );
            assert.equal(notification.repliesFor('m_wrong_chat').length, 0);

            // 2. Top-level @bot /... yields slash-disallowed notice inside help card
            await notification.emit(
                makeBotMessage({
                    messageId: 'm_slash_top',
                    text: '/65001 analysis',
                    senderRole: 'owner',
                }),
            );
            const slashCard = notification.repliesFor('m_slash_top')[0]!.payload;
            assert.match(cardText(slashCard), /取消 \/ 前缀/);
            assert.doesNotMatch(JSON.stringify(slashCard), /`/);

            // 3. Collaborator gets collaborator-scoped help card and is denied lifecycle ops before opening
            await notification.emit(
                makeBotMessage({
                    messageId: 'm_collab_help',
                    text: 'help',
                    senderRole: 'collaborator',
                }),
            );
            const collabHelp = notification.repliesFor('m_collab_help')[0]!.payload;
            assert.equal(collabHelp.header?.title.content, 'BugRCA 群聊指令说明（协作者）');
            assert.doesNotMatch(cardText(collabHelp), /@机器人 bugid analysis|@机器人 member add|`/);

            for (const [idx, cmd] of ['65001 analysis', '65001 force', '65001 close'].entries()) {
                const msgId = `m_collab_deny_${idx}`;
                await notification.emit(
                    makeBotMessage({
                        messageId: msgId,
                        text: cmd,
                        senderRole: 'collaborator',
                    }),
                );
                const reply = notification.repliesFor(msgId)[0]!.payload;
                assert.equal(reply.header?.title.content, '权限不足（仅群项目管理员可执行）');
            }
            assert.equal(store.getSession(65001), undefined);

            // 4. Owner starts analysis cleanly
            await notification.emit(
                makeBotMessage({
                    messageId: 'm_owner_open',
                    text: '65001 analysis',
                    senderRole: 'owner',
                }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(65001)?.status, 'active');

            const ownerCardMsgId = notification.repliesFor('m_owner_open')[1]!.assignedMessageId;
            assert.equal(store.findByFeishuMessageId(ownerCardMsgId)?.chatType, 'group');

            // 5. Collaborator CAN run read-only status/list and follow-ups (both explicit and quote-reply)
            await notification.emit(
                makeBotMessage({
                    messageId: 'm_collab_status',
                    text: '65001 status',
                    senderRole: 'collaborator',
                }),
            );
            await notification.emit(
                makeBotMessage({
                    messageId: 'm_collab_list',
                    text: 'list',
                    senderRole: 'collaborator',
                }),
            );
            await notification.emit(
                makeMessageEvent({
                    messageId: 'm_collab_reply_q',
                    parentId: ownerCardMsgId,
                    text: '/var/log/boot.log why failing?',
                    senderRole: 'collaborator',
                }),
            );
            await router.waitForIdle();
            assert.equal(
                notification.repliesFor('m_collab_status')[0]!.payload.header?.title.content,
                '#65001 Role bug',
            );
            assert.match(cardText(notification.repliesFor('m_collab_list')[0]!.payload), /#65001/);
            assert.equal(seenPrompts[0], '/var/log/boot.log why failing?');

            // 6. Collaborator is STILL denied bare `close`/`force`/`analysis` quote-replies and `bugrca_continue` card clicks
            await notification.emit(
                makeMessageEvent({
                    messageId: 'm_collab_reply_close',
                    parentId: ownerCardMsgId,
                    text: 'close',
                    senderRole: 'collaborator',
                }),
            );
            assert.equal(
                notification.repliesFor('m_collab_reply_close')[0]!.payload.header?.title.content,
                '权限不足（仅群项目管理员可执行）',
            );
            assert.match(
                cardText(notification.repliesFor('m_collab_reply_close')[0]!.payload),
                /不能执行 close 操作/,
            );
            assert.equal(store.getSession(65001)?.status, 'active');

            const collabBtnResp = await notification.emitCardAction({
                messageId: ownerCardMsgId,
                chatId: 'oc_group_1',
                senderRole: 'collaborator',
                actionTag: 'button',
                actionValue: { kind: 'bugrca_continue', bugId: 65001 },
                raw: {},
            });
            assert.match(String((collabBtnResp?.['toast'] as { content?: string })?.content), /仅群项目管理员/);

            // 7. Owner bare `force` quote-reply succeeds
            await notification.emit(
                makeMessageEvent({
                    messageId: 'm_owner_reply_force',
                    parentId: ownerCardMsgId,
                    text: 'force',
                    senderRole: 'owner',
                }),
            );
            await router.waitForIdle();
            assert.equal(store.getSession(65001)?.status, 'force');
        } finally {
            router.stop();
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter rejects out-of-scope product bugs on both analysis and force with clear cards and zero DB residue', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-product-scope-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugs.code-workspace');

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: `Other Product Bug ${bugId}`,
                    status: 'active',
                    product: 99,
                    steps: 'Steps',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            allowedProductIds: [12, 15],
            agent: { provider: 'opencode', timeoutMs: 30_000 },
            zentao,
            store,
            agentClientFactory: (): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => {
                    throw new Error('Agent must not start for out-of-scope product');
                },
                loadSession: async () => {
                    throw new Error('Agent must not start for out-of-scope product');
                },
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentao,
            zentaoBaseUrl: 'https://zd.example.com',
        });
        router.start();

        try {
            // 1. analysis rejects out-of-scope bug
            await notification.emit(
                makeBotMessage({ messageId: 'm_scope_ana', text: '82001 analysis' }),
            );
            await router.waitForIdle();
            const anaReplies = notification.repliesFor('m_scope_ana');
            assert.equal(anaReplies.length, 2);
            const anaRejectCard = anaReplies[1]!.payload;
            assert.equal(anaRejectCard.header?.text_tag_list?.[0]?.text.content, '已拦截');
            assert.match(cardText(anaRejectCard), /产品 #99/);
            assert.match(cardText(anaRejectCard), /#12、#15/);
            assert.equal(store.getSession(82001), undefined);
            assert.equal(store.listFeishuBindingsByBugId(82001).length, 0);

            // 2. force also rejects out-of-scope bug
            await notification.emit(
                makeBotMessage({ messageId: 'm_scope_force', text: '82001 force' }),
            );
            await router.waitForIdle();
            const forceReplies = notification.repliesFor('m_scope_force');
            assert.equal(forceReplies.length, 2);
            const forceRejectCard = forceReplies[1]!.payload;
            assert.equal(forceRejectCard.header?.text_tag_list?.[0]?.text.content, '已拦截');
            assert.match(cardText(forceRejectCard), /产品 #99/);
            assert.equal(store.getSession(82001), undefined);
            assert.equal(store.listFeishuBindingsByBugId(82001).length, 0);
        } finally {
            router.stop();
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FeishuRouter handles missing-logs prompt -> first-time report.md creation -> silent follow-up report.md revision', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-feishu-report-lifecycle-'));
    const store = new BugSessionStore({ dbPath: ':memory:' });
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const worktreeRootDir = path.join(tmpRoot, 'worktrees');
        const workspaceFilePath = path.join(tmpRoot, 'bugrca.code-workspace');

        const zentao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async (bugId) => ({
                bug: {
                    id: bugId,
                    title: 'DingTalk Log Missing Bug',
                    status: 'active',
                    product: 12,
                    steps: '日志：https://space.dingtalk.com/s/example',
                    assignedTo: 'alice',
                    files: {},
                },
                actions: [],
            }),
            downloadFile: async (_url, destPath) => ({ path: destPath, bytesWritten: 0 }),
        };

        let basePermissionCalls = 0;
        const manager = new SessionManager({
            repoPath: repoDir,
            worktreeRootDir,
            workspaceFilePath,
            promptTimeoutMs: 60_000,
            agent: {
                provider: 'claude',
                timeoutMs: 30_000,
                onPermissionRequest: async () => {
                    basePermissionCalls += 1;
                    return 'allow_once' as const;
                },
            },
            zentao,
            store,
            agentClientFactory: (_cwd, agentCfg): SessionAgentClient => ({
                connect: async () => makeFakeInitializeResponse({ loadSession: true }),
                getCapabilities: () => ({ loadSession: true }),
                newSession: async () => ({
                    sessionId: 'acp-dingtalk-1',
                    prompt: async () =>
                        // Turn 1: agent sees empty logs and asks user to download without writing report.md
                        makePromptResult(
                            'acp-dingtalk-1',
                            '日志目录为空，请先手动从钉钉网盘下载日志后告诉我继续分析。',
                        ),
                }),
                loadSession: async ({ sessionId }) => ({
                    sessionId,
                    prompt: async (input) => {
                        const text = String(input);
                        const dir = store.getSession(83001)?.bugLogDir;
                        const reportPath = path.join(dir!, 'report.md');
                        const permDecision = await agentCfg.onPermissionRequest?.({
                            sessionId,
                            toolCallId: 'tc-write-report',
                            kind: 'edit',
                            rawInput: { file_path: reportPath },
                            options: [
                                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                                { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
                            ],
                            rawRequest: {
                                sessionId,
                                toolCall: { toolCallId: 'tc-write-report', kind: 'edit' },
                                options: [],
                            },
                        });
                        assert.equal(permDecision, 'allow_once');

                        if (text.includes('日志已放好')) {
                            await writeFile(
                                reportPath,
                                '## 结论摘要\n补日志后定位到 SPI 超时。\n\n<!-- detail -->\n\n## 详细证据\n- 完整日志证据',
                                'utf8',
                            );
                            return makePromptResult(sessionId, '已将正式报告写入 report.md。');
                        }

                        // Subsequent follow-up revision of existing report.md
                        await writeFile(
                            reportPath,
                            '## 结论摘要\n修订后的根因结论（含 RK2118 确认）。\n\n<!-- detail -->\n\n## 详细证据\n- 修订版细节',
                            'utf8',
                        );
                        return makePromptResult(sessionId, '已按讨论把 RK2118 说明补充进 report.md。');
                    },
                }),
                close: async () => undefined,
            }),
        });

        const notification = new FakeNotificationAdapter();
        const router = new FeishuRouter({
            notification,
            sessionManager: manager,
            store,
            zentao,
            zentaoBaseUrl: 'https://zd.example.com',
        });
        router.start();

        try {
            // 1. Initial open without writing report.md -> blue conversational card, no fake report.md
            await notification.emit(
                makeBotMessage({ messageId: 'm_dt_open', text: '83001 analysis' }),
            );
            await router.waitForIdle();
            const openCard = notification.repliesFor('m_dt_open')[1]!.payload;
            assert.equal(openCard.header?.template, 'wathet');
            assert.equal(openCard.header?.text_tag_list, undefined);
            assert.match(cardText(openCard), /请先手动从钉钉网盘下载日志/);
            const sessionAfterOpen = store.getSession(83001);
            assert.equal(sessionAfterOpen?.summary, undefined);
            await assert.rejects(() =>
                access(path.join(sessionAfterOpen!.bugLogDir!, 'report.md')),
            );

            // 2. Follow-up after logs arrive creates report.md for the first time:
            //    auto-approved (basePermissionCalls stays 0), pushes green Report Card from report.md
            await notification.emit(
                makeBotMessage({ messageId: 'm_dt_logs', text: '83001 日志已放好，请继续分析' }),
            );
            await router.waitForIdle();
            assert.equal(basePermissionCalls, 0);
            const firstReportCard = notification.repliesFor('m_dt_logs')[0]!.payload;
            assert.equal(firstReportCard.header?.template, 'green');
            assert.equal(firstReportCard.header?.text_tag_list?.[0]?.text.content, '分析完成');
            assert.match(cardText(firstReportCard), /补日志后定位到 SPI 超时/);
            assert.match(JSON.stringify(firstReportCard), /collapsible_panel/);
            assert.match(JSON.stringify(firstReportCard), /完整日志证据/);
            assert.match(store.getSession(83001)?.summary ?? '', /补日志后定位到 SPI 超时/);

            // 3. Subsequent follow-up modifying existing report.md:
            //    delegates to basePermissionHandler (basePermissionCalls becomes 1),
            //    silently syncs summary, and Feishu sends ONLY brief blue reply without full report spam
            await notification.emit(
                makeBotMessage({
                    messageId: 'm_dt_revise',
                    text: '83001 把 RK2118 确认项补充到 report.md 里',
                }),
            );
            await router.waitForIdle();
            assert.equal(basePermissionCalls, 1);
            const reviseCard = notification.repliesFor('m_dt_revise')[0]!.payload;
            assert.equal(reviseCard.header?.template, 'wathet');
            assert.equal(reviseCard.header?.text_tag_list, undefined);
            assert.match(cardText(reviseCard), /已按讨论把 RK2118 说明补充进 report\.md/);
            assert.doesNotMatch(cardText(reviseCard), /修订版细节/);
            assert.match(store.getSession(83001)?.summary ?? '', /修订后的根因结论（含 RK2118 确认）/);
        } finally {
            router.stop();
        }
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
