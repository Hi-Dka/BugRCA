import path from 'node:path';
import {
    createReadOnlyExecutePermissionHandler,
    isDefaultReadOnlyExecuteHandler,
} from './agent';
import { loadAgentPromptTemplatesSync, type ResolvedBugRcaConfig } from './config';
import { GatewayClient, logger, resolveDefaultReceiverTarget, type NotificationTransport } from '@bugrca/shared';
import { FeishuPermissionCoordinator, FeishuRouter } from './bot';
import { buildDingTalkQrCard, buildDingTalkQrResolvedCard } from './bot/cards';
import { BugSessionStore, SessionManager } from './session';
import { ZenTaoClient } from './zentao';

const log = logger.tag('BugRcaApp');

export type BugRcaAppZenTao = Pick<
    ZenTaoClient,
    'login' | 'getAllBugs' | 'getBugDetail' | 'downloadFile'
> &
    Partial<Pick<ZenTaoClient, 'downloadDingTalkFile'>>;

export type BugRcaAppNotification = Pick<
    NotificationTransport,
    'onMessage' | 'replyCard' | 'createCard' | 'start' | 'stop'
> &
    Partial<
        Pick<
            NotificationTransport,
            'sendCard' | 'patchCard' | 'onCardAction' | 'getBotOpenId' | 'uploadImage'
        >
    >;

/**
 * Optional dependency injection overrides accepted by `createBugRcaApp` for replacing ZenTao, notification, or agent client factories.
 */
export interface BugRcaAppDeps {
    createZenTaoClient?: ((baseUrl: string) => BugRcaAppZenTao) | undefined;
    createNotificationClient?:
        | ((config: ResolvedBugRcaConfig['feishu']) => BugRcaAppNotification)
        | undefined;
    agentClientFactory?: ConstructorParameters<typeof SessionManager>[0]['agentClientFactory'];
}

/**
 * Assembled BugRCA runtime application exposing its core subsystems and `start`/`stop` lifecycle controls.
 */
export interface BugRcaApp {
    readonly config: ResolvedBugRcaConfig;
    readonly store: BugSessionStore;
    readonly zentao: BugRcaAppZenTao;
    readonly sessionManager: SessionManager;
    readonly notification: BugRcaAppNotification;
    readonly router: FeishuRouter;
    start(): Promise<void>;
    stop(): Promise<void>;
}

/**
 * Builds the deduplicated list of non-empty Feishu group chat IDs claimed by this client from `defaultChatId` and `allowedChatIds`.
 *
 * @param feishu - Resolved Feishu gateway configuration.
 * @returns Deduplicated array of trimmed chat IDs.
 */
function resolveClaimedChatIds(feishu: ResolvedBugRcaConfig['feishu']): string[] {
    const ids = [feishu.defaultChatId, ...(feishu.allowedChatIds ?? [])]
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    return [...new Set(ids)];
}

/**
 * Assembles the BugRCA runtime graph (`BugSessionStore`, `ZenTaoClient`, `SessionManager`,
 * `GatewayClient`, `FeishuRouter`, and optional background ZenTao poller) from a
 * resolved gateway-mode configuration object.
 */
export function createBugRcaApp(
    config: ResolvedBugRcaConfig,
    deps: BugRcaAppDeps = {},
): BugRcaApp {
    const store = new BugSessionStore(config.storage);
    const zentao = deps.createZenTaoClient
        ? deps.createZenTaoClient(config.zentao.baseUrl)
        : new ZenTaoClient({
              baseUrl: config.zentao.baseUrl,
              productIds: config.zentao.productIds,
              ...(config.zentao.productConcurrency !== undefined && {
                  productConcurrency: config.zentao.productConcurrency,
              }),
          });

    const claimedChatIds = resolveClaimedChatIds(config.feishu);

    const notification = deps.createNotificationClient
        ? deps.createNotificationClient(config.feishu)
        : new GatewayClient({
              gatewayUrl: config.feishu.gatewayUrl,
              email: config.feishu.email,
              password: config.feishu.password,
              claimedChatIds,
              defaultChatId: config.feishu.defaultChatId,
              ...(config.feishu.botOpenId !== undefined && {
                  botOpenId: config.feishu.botOpenId,
              }),
              ...(config.feishu.reconnectDelayMs !== undefined && {
                  reconnectDelayMs: config.feishu.reconnectDelayMs,
              }),
              ...(config.feishu.maxReconnectDelayMs !== undefined && {
                  maxReconnectDelayMs: config.feishu.maxReconnectDelayMs,
              }),
              ...(config.feishu.heartbeatIntervalMs !== undefined && {
                  heartbeatIntervalMs: config.feishu.heartbeatIntervalMs,
              }),
              ...(config.feishu.heartbeatTimeoutMs !== undefined && {
                  heartbeatTimeoutMs: config.feishu.heartbeatTimeoutMs,
              }),
          });

    const approvalEnabled = config.feishu.permissionApproval?.enabled !== false;
    const approvalTimeoutMs = config.feishu.permissionApproval?.timeoutMs;
    const canPromptFeishu =
        approvalEnabled &&
        approvalTimeoutMs !== undefined &&
        typeof notification.onCardAction === 'function' &&
        typeof notification.sendCard === 'function';
    const shouldAttachFeishuApproval =
        canPromptFeishu &&
        (config.agent.onPermissionRequest === undefined ||
            isDefaultReadOnlyExecuteHandler(config.agent.onPermissionRequest));

    const permissionCoordinator = shouldAttachFeishuApproval
        ? new FeishuPermissionCoordinator({
              notification: {
                  replyCard: notification.replyCard.bind(notification),
                  sendCard: notification.sendCard!.bind(notification),
                  ...(typeof notification.patchCard === 'function' && {
                      patchCard: notification.patchCard.bind(notification),
                  }),
                  createCard: notification.createCard.bind(notification),
                  onCardAction: notification.onCardAction!.bind(notification),
              },
              store,
              zentaoBaseUrl: config.zentao.baseUrl,
              defaultChatId: config.feishu.defaultChatId,
              allowedChatIds: claimedChatIds,
              ...(config.feishu.allowedUserIds !== undefined && {
                  allowedUserIds: config.feishu.allowedUserIds,
              }),
              ...(config.feishu.allowedOpenIds !== undefined && {
                  allowedOpenIds: config.feishu.allowedOpenIds,
              }),
              approvalTimeoutMs,
          })
        : undefined;

    const { prompts: resolvedPrompts, ...pureAgentConfig } = config.agent;
    const promptTemplates =
        resolvedPrompts !== undefined
            ? loadAgentPromptTemplatesSync(resolvedPrompts, config.configPath)
            : undefined;

    const dingtalkStorageStatePath =
        config.storage.dbPath && config.storage.dbPath !== ':memory:'
            ? path.join(path.dirname(config.storage.dbPath), 'dingtalk-storage-state.json')
            : undefined;

    const sessionManager = new SessionManager({
        repoPath: config.session.repoPath,
        worktreeRootDir: config.session.worktreeRootDir,
        workspaceFilePath: config.session.workspaceFilePath,
        ...(config.session.startPoint !== undefined && { startPoint: config.session.startPoint }),
        promptTimeoutMs: config.session.promptTimeoutMs,
        ...(config.session.formatBranchName !== undefined && {
            formatBranchName: config.session.formatBranchName,
        }),
        ...(config.session.formatWorktreeDirName !== undefined && {
            formatWorktreeDirName: config.session.formatWorktreeDirName,
        }),
        ...(promptTemplates !== undefined && { promptTemplates }),
        allowedProductIds: config.zentao.productIds,
        ...(config.session.buildInitialPrompt !== undefined && {
            buildInitialPrompt: config.session.buildInitialPrompt,
        }),
        ...(config.session.buildFallbackPrompt !== undefined && {
            buildFallbackPrompt: config.session.buildFallbackPrompt,
        }),
        ...(config.session.mcpServers !== undefined && {
            mcpServers: config.session.mcpServers,
        }),
        ...(dingtalkStorageStatePath !== undefined && { dingtalkStorageStatePath }),
        onDingTalkQrCode: async ({ bugId, url, event }) => {
            if (typeof notification.sendCard !== 'function') {
                return;
            }
            const target = resolveDefaultReceiverTarget(config.feishu);
            if (!target) {
                return;
            }

            let imageKey: string | undefined;
            let uploadError: string | undefined;
            if (typeof notification.uploadImage === 'function') {
                try {
                    const uploaded = await notification.uploadImage(event.imageBuffer);
                    imageKey = uploaded.imageKey;
                } catch (err) {
                    uploadError = err instanceof Error ? err.message : String(err);
                    log.warn(
                        `Failed uploading DingTalk QR image for bug #${bugId} (check Feishu im:resource permission): ${uploadError}`,
                    );
                }
            } else {
                uploadError = 'Notification transport does not support uploadImage';
            }

            const cardOpts: Parameters<typeof buildDingTalkQrCard>[1] = {
                bugId,
                shareUrl: url,
            };
            if (imageKey !== undefined) cardOpts.imageKey = imageKey;
            if (event.savedPath !== undefined) cardOpts.localQrPath = event.savedPath;
            if (uploadError !== undefined) cardOpts.uploadError = uploadError;

            const card = buildDingTalkQrCard(notification.createCard(), cardOpts);
            let sentMessageId: string | undefined;
            try {
                const sent = await notification.sendCard(target, card);
                sentMessageId = sent.messageId;
            } catch (sendErr) {
                log.warn(
                    `Failed sending DingTalk QR card for bug #${bugId}: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
                );
                return undefined;
            }

            if (!sentMessageId || typeof notification.patchCard !== 'function') {
                return undefined;
            }

            const messageIdToPatch = sentMessageId;
            const patchCard = notification.patchCard.bind(notification);
            return async (outcome) => {
                const resolvedOpts: Parameters<typeof buildDingTalkQrResolvedCard>[1] = {
                    bugId,
                    shareUrl: url,
                    status: outcome.status,
                };
                if (outcome.filename !== undefined) resolvedOpts.filename = outcome.filename;
                if (outcome.errorMessage !== undefined) {
                    resolvedOpts.errorMessage = outcome.errorMessage;
                }
                const resolvedCard = buildDingTalkQrResolvedCard(
                    notification.createCard(),
                    resolvedOpts,
                );
                try {
                    await patchCard(messageIdToPatch, resolvedCard);
                } catch (patchErr) {
                    log.warn(
                        `Failed patching DingTalk QR card (${messageIdToPatch}) for bug #${bugId}: ${patchErr instanceof Error ? patchErr.message : String(patchErr)}`,
                    );
                }
            };
        },
        agent: pureAgentConfig,
        zentao,
        store,
        ...(permissionCoordinator !== undefined && {
            createPermissionRequestHandler: (approvalContext) =>
                createReadOnlyExecutePermissionHandler(
                    permissionCoordinator.createHandler(approvalContext),
                ),
        }),
        ...(deps.agentClientFactory !== undefined && {
            agentClientFactory: deps.agentClientFactory,
        }),
    });

    const router = new FeishuRouter({
        notification,
        sessionManager,
        store,
        zentao,
        zentaoBaseUrl: config.zentao.baseUrl,
        defaultChatId: config.feishu.defaultChatId,
        allowedChatIds: claimedChatIds,
        ...(config.feishu.botOpenId !== undefined && {
            botOpenId: config.feishu.botOpenId,
        }),
        ...(typeof notification.getBotOpenId === 'function' && {
            getBotOpenId: notification.getBotOpenId.bind(notification),
        }),
        ...(config.feishu.allowedUserIds !== undefined && {
            allowedUserIds: config.feishu.allowedUserIds,
        }),
        ...(config.feishu.allowedOpenIds !== undefined && {
            allowedOpenIds: config.feishu.allowedOpenIds,
        }),
        ...(config.feishu.maxCardMarkdownLength !== undefined && {
            maxCardMarkdownLength: config.feishu.maxCardMarkdownLength,
        }),
        ...(promptTemplates !== undefined && {
            promptTemplates,
            ...(promptTemplates.detailSeparator !== undefined && {
                detailSeparator: promptTemplates.detailSeparator,
            }),
        }),
        onBackgroundError: async (error, event) => {
            const msg = error instanceof Error ? error.message : String(error);
            log.error(
                `Feishu background task failed (messageId=${event.messageId}, chatId=${event.chatId}): ${msg}`,
            );
            const target = event.chatId
                ? ({ type: 'chat_id', id: event.chatId } as const)
                : resolveDefaultReceiverTarget(config.feishu);
            const errCard = notification
                .createCard()
                .setTitle('后台处理异常', 'red')
                .setIcon('warning_outlined', 'red')
                .addHeaderTag('异常', 'red')
                .setWidthMode('default')
                .addMarkdown(`处理飞书消息时发生后台错误：${msg}`);
            try {
                if (target && typeof notification.sendCard === 'function') {
                    await notification.sendCard(target, errCard);
                } else if (event.messageId) {
                    await notification.replyCard(event.messageId, errCard);
                }
            } catch (notifyErr) {
                log.warn(`Failed sending onBackgroundError notice card: ${String(notifyErr)}`);
            }
        },
    });

    let started = false;
    let stopping = false;
    let stopPromise: Promise<void> | undefined;
    let pollerTimer: ReturnType<typeof setTimeout> | undefined;
    let pollerAbortController: AbortController | undefined;
    let activePollerPromise: Promise<void> | undefined;

    const scheduleNextPoll = (): void => {
        if (stopping || !config.poller.enabled) {
            return;
        }
        pollerTimer = setTimeout(() => {
            pollerTimer = undefined;
            void runPollCycle();
        }, config.poller.intervalMs);
    };

    const runPollCycle = async (): Promise<void> => {
        if (stopping || !config.poller.enabled) {
            return;
        }
        const controller = new AbortController();
        pollerAbortController = controller;

        const executeCycle = async (): Promise<void> => {
            try {
                const res = await sessionManager.syncWithZenTao({
                    signal: controller.signal,
                    concurrency: config.poller.concurrency,
                    onOpenResult: (outcome) => router.notifyPollerOpenResult(outcome),
                    onOpenError: (info) => router.notifyPollerOpenError(info),
                    onClosed: (info) => router.notifyPollerClosed(info),
                });
                log.info(
                    `ZenTao sync complete: opened=${res.opened.length}, reopened=${res.reopened.length}, closed=${res.closed.length}, errors=${res.errors.length}`,
                );
            } catch (err) {
                if (!controller.signal.aborted) {
                    log.error(`ZenTao sync failed: ${err instanceof Error ? err.message : String(err)}`);
                }
            } finally {
                if (pollerAbortController === controller) {
                    pollerAbortController = undefined;
                }
                if (activePollerPromise === cycle) {
                    activePollerPromise = undefined;
                }
                scheduleNextPoll();
            }
        };

        const cycle = executeCycle();
        activePollerPromise = cycle;
        await cycle;
    };

    return {
        config,
        store,
        zentao,
        sessionManager,
        notification,
        router,

        async start(): Promise<void> {
            if (started) {
                return;
            }
            stopping = false;
            log.info(`Logging into ZenTao at ${config.zentao.baseUrl}`);
            await zentao.login(config.zentao.account, config.zentao.password);

            const recovered = await sessionManager.recoverInterruptedSessions();
            if (recovered.length > 0) {
                log.warn(
                    `Recovered ${recovered.length} interrupted analyzing session(s) on startup: ${recovered.map((s) => s.bugId).join(', ')}`,
                );
            }

            permissionCoordinator?.start();
            router.start();
            log.info(`Connecting to BugRCA Feishu gateway at ${config.feishu.gatewayUrl}`);
            await notification.start();

            started = true;
            if (config.poller.enabled) {
                log.info(
                    `Starting ZenTao poller (interval=${config.poller.intervalMs}ms, concurrency=${config.poller.concurrency})`,
                );
                void runPollCycle();
            }
            log.info('BugRCA app started');
        },

        async stop(): Promise<void> {
            if (stopPromise) {
                return stopPromise;
            }
            if (stopping) {
                return;
            }
            stopping = true;

            stopPromise = (async () => {
                log.info('Stopping BugRCA app');

                if (pollerTimer !== undefined) {
                    clearTimeout(pollerTimer);
                    pollerTimer = undefined;
                }
                pollerAbortController?.abort();

                router.stop();
                permissionCoordinator?.stop();
                await Promise.allSettled([
                    router.waitForIdle(),
                    activePollerPromise ?? Promise.resolve(),
                ]);

                await notification.stop();
                store.close();
                started = false;
                log.info('BugRCA app stopped');
            })();

            try {
                await stopPromise;
            } finally {
                stopPromise = undefined;
            }
        },
    };
}
