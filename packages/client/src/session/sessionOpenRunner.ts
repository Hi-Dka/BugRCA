import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { AgentError } from '../agent';
import { logger } from '@bugrca/shared';
import { type BugId, type ZenTaoBugDetailData } from '../zentao';
import {
    diffReportFileSnapshot,
    prepareBugLogDirectory,
    resolveAllowedReportPaths,
    restoreArchivedBugLogDirectory,
    snapshotReportFile,
} from './buglog';
import { SessionError } from './errors/SessionError';
import {
    type ResolvedSessionConfig,
    type SessionAbortRegistry,
    normalizeSessionRunError,
    throwIfSessionAborted,
} from './sessionAbortRegistry';
import {
    type OpenSessionOptions,
    type OpenSessionResult,
    type SessionAgentClient,
} from './types/SessionTypes';
import {
    type WorkspaceProvisionState,
    provisionBugWorktree,
    rollbackBugWorktree,
    updateWorkspaceFolderTitle,
} from './worktreeProvisioner';

const log = logger.tag('SessionManager');

/**
 * Dependencies injected into `runOpenSession`, including resolved config, lock/abort registry, and remote fetch cooldown tracking.
 */
export interface OpenRunnerDeps {
    config: ResolvedSessionConfig;
    registry: SessionAbortRegistry;
    lastFetchAtByRef: Map<string, number>;
}

/**
 * Verifies that a ZenTao bug belongs to one of the configured `allowedProductIds`, throwing a `productMismatch` `SessionError` if not.
 *
 * @param config - Resolved session configuration containing optional `allowedProductIds`.
 * @param bugId - Bug identifier being checked.
 * @param detail - ZenTao bug detail payload containing the bug's product ID and title.
 */
function assertBugProductAllowed(
    config: ResolvedSessionConfig,
    bugId: BugId,
    detail: ZenTaoBugDetailData,
): void {
    const allowed = config.allowedProductIds;
    if (allowed === undefined) {
        return;
    }
    const productId = detail.bug.product;
    if (productId === undefined || !allowed.has(productId)) {
        throw SessionError.productMismatch({
            bugId,
            bugProductId: productId,
            allowedProductIds: [...allowed],
            bugTitle: detail.bug.title,
        });
    }
}

/**
 * Opens, reopens, promotes, or reuses a bug analysis session under per-bug locking and abort tracking.
 * Handles re-entry guards, optional ZenTao product/terminal checks, worktree and `BugLog` provisioning, initial ACP agent prompt execution, report diffing, and rollback to `'failed'` on error.
 *
 * @param deps - Runner dependencies providing resolved config, `SessionAbortRegistry`, and fetch cooldown map.
 * @param bugId - Validated bug identifier to open.
 * @param options - Options controlling open mode (`'normal'` or `'force'`), trigger source, terminal skip check, initial prompt, and abort signal.
 * @returns An `OpenSessionResult` describing whether the session was opened, reopened, promoted, reused, or skipped as terminal.
 */
export async function runOpenSession(
    deps: OpenRunnerDeps,
    bugId: BugId,
    options: OpenSessionOptions,
): Promise<OpenSessionResult> {
    const { config, registry, lastFetchAtByRef } = deps;
    const mode = options.mode ?? 'normal';
    const isForceMode = mode === 'force';

    if (isForceMode) {
        const current = config.store.getSession(bugId);
        if (current?.status === 'analyzing') {
            throw SessionError.state(
                `Bug session ${bugId} is currently analyzing and cannot be force-opened`,
                bugId,
            );
        }
    }

    const { signal, unregister } = registry.registerAbortController(bugId, options.signal);

    try {
        return await registry.withBugLock(bugId, async () => {
            throwIfSessionAborted(signal, bugId);

            const existing = config.store.getSession(bugId);
            if (isForceMode) {
                if (existing?.status === 'analyzing') {
                    throw SessionError.state(
                        `Bug session ${bugId} is currently analyzing and cannot be force-opened`,
                        bugId,
                    );
                }
                if (existing?.status === 'active' || existing?.status === 'force') {
                    if (config.allowedProductIds !== undefined) {
                        const existingDetail = await config.zentao.getBugDetail(bugId, { signal });
                        throwIfSessionAborted(signal, bugId);
                        assertBugProductAllowed(config, bugId, existingDetail);
                    }
                    const promoted = config.store.promoteToForce(
                        bugId,
                        config.now().toISOString(),
                    );
                    return {
                        action: promoted.promoted ? 'promoted' : 'reused',
                        session: promoted.session,
                    };
                }
            } else if (
                existing &&
                (existing.status === 'analyzing' ||
                    existing.status === 'active' ||
                    existing.status === 'force' ||
                    existing.status === 'force_closed')
            ) {
                log.debug(
                    `Re-entry guard reused session for bug ${bugId} (status=${existing.status})`,
                );
                return { action: 'reused', session: existing };
            }

            let preFetchedDetail: ZenTaoBugDetailData | undefined;
            const shouldCheckProduct = config.allowedProductIds !== undefined;
            const shouldCheckTerminal = !isForceMode && Boolean(options.skipIfZenTaoTerminal);
            if (shouldCheckProduct || shouldCheckTerminal) {
                preFetchedDetail = await config.zentao.getBugDetail(bugId, { signal });
                throwIfSessionAborted(signal, bugId);
                assertBugProductAllowed(config, bugId, preFetchedDetail);

                if (
                    shouldCheckTerminal &&
                    (preFetchedDetail.bug.status === 'closed' ||
                        preFetchedDetail.bug.status === 'resolved')
                ) {
                    log.debug(
                        `Skipped terminal ZenTao bug ${bugId} (status=${preFetchedDetail.bug.status})`,
                    );
                    return {
                        action: 'skipped_terminal',
                        bugId,
                        zentaoDetail: preFetchedDetail,
                    };
                }
            }

            const source = options.source ?? 'manual';
            const trackAssigntome = options.trackAssigntome ?? source === 'poller';
            const branchName = config.formatBranchName(bugId);
            const worktreePath = path.resolve(
                config.worktreeRootDir,
                config.formatWorktreeDirName(bugId),
            );

            const claim = config.store.claimForOpen({
                bugId,
                title: preFetchedDetail?.bug.title ?? `Bug #${bugId}`,
                triggerSource: source,
                trackAssigntome,
                provider: config.agent.provider,
                branchName,
                worktreePath,
                allowForceReopen: isForceMode,
                now: config.now().toISOString(),
            });

            if (!claim.claimed) {
                log.debug(
                    `Re-entry guard reused session for bug ${bugId} (status=${claim.session.status})`,
                );
                return { action: 'reused', session: claim.session };
            }

            try {
                options.onClaimed?.(claim.session);
            } catch (hookErr) {
                log.warn(`onClaimed callback failed for bug ${bugId}: ${String(hookErr)}`);
            }

            const provisionState: WorkspaceProvisionState = {};
            let client: SessionAgentClient | undefined;
            const turnController = new AbortController();
            const turnSignal = AbortSignal.any([signal, turnController.signal]);

            try {
                await restoreArchivedBugLogDirectory(config.repoPath, bugId);
                const startPoint = options.startPoint ?? config.startPoint;
                const provisionedWorktreePath = await provisionBugWorktree(
                    {
                        repoPath: config.repoPath,
                        worktreeRootDir: config.worktreeRootDir,
                        workspaceFilePath: config.workspaceFilePath,
                        bugId,
                        worktreePath,
                        branchName,
                        startPoint,
                        signal,
                        withRepoLock: (task) => registry.withRepoLock(task),
                        lastFetchAtByRef,
                        now: config.now,
                    },
                    provisionState,
                );

                const detail =
                    preFetchedDetail ??
                    (await config.zentao.getBugDetail(bugId, { signal }));
                throwIfSessionAborted(signal, bugId);

                await updateWorkspaceFolderTitle(
                    config.workspaceFilePath,
                    provisionedWorktreePath,
                    bugId,
                    detail,
                );

                const bugLog = await prepareBugLogDirectory({
                    worktreePath: provisionedWorktreePath,
                    bugId,
                    detail,
                    zentao: config.zentao,
                    now: config.now(),
                    signal,
                    dingtalkStorageStatePath: config.dingtalkStorageStatePath,
                    dingtalkDownloadQueue: config.dingtalkDownloadQueue,
                    onDingTalkQrCode: config.onDingTalkQrCode,
                });

                const persistentBugLogDir = await realpath(bugLog.bugLogDir).catch(
                    () => bugLog.bugLogDir,
                );

                throwIfSessionAborted(signal, bugId);
                config.store.updateProvisionedDetails(bugId, {
                    title: detail.bug.title,
                    zentaoStatus: detail.bug.status,
                    ...(detail.bug.assignedTo !== undefined && {
                        assignedTo: detail.bug.assignedTo,
                    }),
                    bugLogDir: persistentBugLogDir,
                    now: config.now().toISOString(),
                });

                const beforeReport = await snapshotReportFile(persistentBugLogDir);
                const allowedReportPaths = resolveAllowedReportPaths(
                    bugLog.bugLogDir,
                    persistentBugLogDir,
                );

                throwIfSessionAborted(signal, bugId);
                client = config.createAgentClient(provisionedWorktreePath, {
                    bugId,
                    bugTitle: detail.bug.title,
                    ...(options.replyTarget !== undefined && { replyTarget: options.replyTarget }),
                    signal: turnSignal,
                    allowedReportPaths,
                    allowExistingReportUpdate: false,
                });
                await client.connect();
                throwIfSessionAborted(signal, bugId);
                const acpSession = await client.newSession({
                    cwd: provisionedWorktreePath,
                    ...(config.mcpServers !== undefined && {
                        mcpServers: config.mcpServers,
                    }),
                });

                const promptText =
                    options.initialPrompt ??
                    config.buildInitialPrompt({
                        bugId,
                        detail,
                        worktreePath: provisionedWorktreePath,
                        bugLogDir: bugLog.bugLogDir,
                        downloadedFiles: bugLog.downloadedFiles,
                        bugLog,
                    });

                const promptResult = await acpSession.prompt(promptText, {
                    timeoutMs: config.promptTimeoutMs,
                    signal: turnSignal,
                });
                if (promptResult.stopReason !== 'end_turn') {
                    log.warn(
                        `Initial prompt for bug ${bugId} finished with stopReason=${promptResult.stopReason}`,
                    );
                } else {
                    log.debug(
                        `Initial prompt for bug ${bugId} finished (stopReason=end_turn, chars=${promptResult.text.length})`,
                    );
                }

                throwIfSessionAborted(signal, bugId);
                const afterReport = await snapshotReportFile(persistentBugLogDir);
                const reportDiff = diffReportFileSnapshot(beforeReport, afterReport);

                const activeSession = config.store.markActive(bugId, {
                    agentSessionId: acpSession.sessionId,
                    status: isForceMode ? 'force' : 'active',
                    ...(reportDiff.change === 'created' &&
                        reportDiff.content !== undefined && {
                            summary: reportDiff.content,
                        }),
                    initialStopReason: promptResult.stopReason,
                    now: config.now().toISOString(),
                });

                return {
                    action: claim.isReopen ? 'reopened' : 'opened',
                    session: activeSession,
                    promptResult,
                    reportChange: reportDiff.change,
                    ...(reportDiff.content !== undefined && { reportMarkdown: reportDiff.content }),
                };
            } catch (err) {
                if (
                    err instanceof AgentError &&
                    err.kind === 'timeout' &&
                    !turnController.signal.aborted
                ) {
                    turnController.abort(err);
                }
                await rollbackBugWorktree(
                    {
                        repoPath: config.repoPath,
                        workspaceFilePath: config.workspaceFilePath,
                        bugId,
                        branchName,
                        withRepoLock: (task) => registry.withRepoLock(task),
                    },
                    provisionState,
                );

                const normalized = normalizeSessionRunError(
                    err,
                    signal,
                    bugId,
                    `Failed to open session for bug ${bugId}`,
                );

                config.store.markFailed(bugId, {
                    errorMessage: normalized.message,
                    clearWorkspacePaths: true,
                    now: config.now().toISOString(),
                });

                throw normalized;
            } finally {
                if (!turnController.signal.aborted) {
                    turnController.abort();
                }
                if (client) {
                    await client.close().catch((closeErr: unknown) => {
                        log.warn(
                            `Failed closing AgentClient for bug ${bugId}: ${String(closeErr)}`,
                        );
                    });
                }
            }
        });
    } finally {
        unregister();
    }
}
