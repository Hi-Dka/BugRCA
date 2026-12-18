import {
    createReadOnlyExecutePermissionHandler,
    isDefaultReadOnlyExecuteHandler,
} from './agent';
import { type ResolvedBugRcaConfig } from './config';
import { GatewayNotificationClient, resolveDefaultReceiverTarget } from './notification';
import {
    BugSessionStore,
    FeishuPermissionCoordinator,
    FeishuRouter,
    SessionManager,
} from './session';
import { logger } from './utils';
import { ZenTaoClient } from './zentao';

const log = logger.tag('BugRcaApp');

export type BugRcaAppZenTao = Pick<
    ZenTaoClient,
    'login' | 'getAllBugs' | 'getBugDetail' | 'downloadFile'
>;

export type BugRcaAppNotification = Pick<
    GatewayNotificationClient,
    'onMessage' | 'replyCard' | 'createCard' | 'start' | 'stop'
> &
    Partial<
        Pick<
            GatewayNotificationClient,
            'sendCard' | 'patchCard' | 'onCardAction' | 'getBotOpenId'
        >
    >;

export interface BugRcaAppDeps {
    createZenTaoClient?: ((baseUrl: string) => BugRcaAppZenTao) | undefined;
    createNotificationClient?:
        | ((config: ResolvedBugRcaConfig['feishu']) => BugRcaAppNotification)
        | undefined;
    agentClientFactory?: ConstructorParameters<typeof SessionManager>[0]['agentClientFactory'];
}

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

function resolveClaimedChatIds(feishu: ResolvedBugRcaConfig['feishu']): string[] {
    const ids = [feishu.defaultChatId, ...(feishu.allowedChatIds ?? [])]
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    return [...new Set(ids)];
}

/**
 * Assembles the BugRCA runtime graph (`BugSessionStore`, `ZenTaoClient`, `SessionManager`,
 * `GatewayNotificationClient`, `FeishuRouter`, and optional background ZenTao poller) from a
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
              ...(config.zentao.productConcurrency !== undefined && {
                  productConcurrency: config.zentao.productConcurrency,
              }),
          });

    const claimedChatIds = resolveClaimedChatIds(config.feishu);

    const notification = deps.createNotificationClient
        ? deps.createNotificationClient(config.feishu)
        : new GatewayNotificationClient({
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
        ...(config.session.buildInitialPrompt !== undefined && {
            buildInitialPrompt: config.session.buildInitialPrompt,
        }),
        ...(config.session.buildFallbackPrompt !== undefined && {
            buildFallbackPrompt: config.session.buildFallbackPrompt,
        }),
        ...(config.session.mcpServers !== undefined && {
            mcpServers: config.session.mcpServers,
        }),
        agent: config.agent,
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
