import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { AgentClient, AgentError } from '../agent';
import { logger } from '../utils';
import { type BugId, type ZenTaoBugDetailData, toBugId } from '../zentao';
import {
    archiveBugLogDirectory,
    prepareBugLogDirectory,
    restoreArchivedBugLogDirectory,
    writeBugReportMarkdown,
} from './bugLog';
import { extractFinalResponseFromPromptResult } from './reportFormat';
import { SessionError } from './errors/SessionError';
import { defaultFallbackPrompt, defaultInitialPrompt } from './prompts';
import { type BugSessionStore } from './store/BugSessionStore';
import {
    type ActiveOpenSessionResult,
    type BugSessionRecord,
    type CloseSessionOptions,
    type CloseSessionResult,
    type FallbackPromptContext,
    type InitialPromptContext,
    type OpenSessionOptions,
    type OpenSessionResult,
    type PermissionApprovalContext,
    type PromptSessionMode,
    type PromptSessionOptions,
    type PromptSessionResult,
    type SessionAgentClient,
    type SessionAgentSession,
    type SessionConfig,
    type SyncResult,
} from './types/SessionTypes';
import {
    type WorkspaceProvisionState,
    provisionBugWorktree,
    rollbackBugWorktree,
    teardownBugWorktree,
    updateWorkspaceFolderTitle,
} from './worktreeProvisioner';
import { type SyncWithZenTaoOptions, syncZenTaoSessions } from './zenTaoSync';

const log = logger.tag('SessionManager');

function validateAbsolutePath(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw SessionError.validation(`${fieldName} must be a non-empty string`);
    }
    if (!path.isAbsolute(value)) {
        throw SessionError.validation(`${fieldName} must be an absolute path: ${value}`);
    }
    return path.resolve(value);
}

interface ResolvedSessionConfig {
    repoPath: string;
    worktreeRootDir: string;
    workspaceFilePath: string;
    startPoint: string | undefined;
    agent: SessionConfig['agent'];
    zentao: SessionConfig['zentao'];
    store: BugSessionStore;
    createAgentClient: (cwd: string, approvalContext: PermissionApprovalContext) => SessionAgentClient;
    buildInitialPrompt: (ctx: InitialPromptContext) => string;
    buildFallbackPrompt: (ctx: FallbackPromptContext) => string;
    formatBranchName: (bugId: BugId) => string;
    formatWorktreeDirName: (bugId: BugId) => string;
    now: () => Date;
    promptTimeoutMs: number;
    mcpServers: SessionConfig['mcpServers'];
}

function validatePositiveFiniteMs(value: unknown, fieldName: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw SessionError.validation(
            `${fieldName} must be explicitly configured as a positive finite number`,
        );
    }
    return value;
}

function resolveSessionConfig(config: SessionConfig): ResolvedSessionConfig {
    const repoPath = validateAbsolutePath(config.repoPath, 'repoPath');
    const worktreeRootDir = validateAbsolutePath(config.worktreeRootDir, 'worktreeRootDir');
    const workspaceFilePath = validateAbsolutePath(config.workspaceFilePath, 'workspaceFilePath');
    const promptTimeoutMs = validatePositiveFiniteMs(config.promptTimeoutMs, 'promptTimeoutMs');

    return {
        repoPath,
        worktreeRootDir,
        workspaceFilePath,
        startPoint: config.startPoint,
        agent: config.agent,
        zentao: config.zentao,
        store: config.store,
        createAgentClient: (
            cwd: string,
            approvalContext: PermissionApprovalContext,
        ): SessionAgentClient => {
            const customPermissionHandler = config.createPermissionRequestHandler?.(approvalContext);
            const effectiveAgentConfig =
                customPermissionHandler !== undefined
                    ? { ...config.agent, onPermissionRequest: customPermissionHandler }
                    : config.agent;

            if (config.agentClientFactory) {
                return config.agentClientFactory(cwd, effectiveAgentConfig);
            }
            return new AgentClient({ ...effectiveAgentConfig, cwd });
        },
        buildInitialPrompt: config.buildInitialPrompt ?? defaultInitialPrompt,
        buildFallbackPrompt: config.buildFallbackPrompt ?? defaultFallbackPrompt,
        formatBranchName: config.formatBranchName ?? ((bugId) => `rca/bug-${bugId}`),
        formatWorktreeDirName: config.formatWorktreeDirName ?? ((bugId) => `bug-${bugId}`),
        now: config.now ?? (() => new Date()),
        promptTimeoutMs,
        mcpServers: config.mcpServers,
    };
}

/**
 * Orchestrates single-bug RCA windows across SQLite persistence, Git worktrees,
 * VS Code `.code-workspace` registration, ZenTao `BugLog` materialization, and
 * on-demand ACP `AgentClient` turns.
 */
export class SessionManager {
    private readonly config: ResolvedSessionConfig;
    private readonly locks = new Map<string, Promise<void>>();
    private readonly inFlightControllers = new Map<number, Set<AbortController>>();
    private readonly lastFetchAtByRef = new Map<string, number>();

    constructor(config: SessionConfig) {
        this.config = resolveSessionConfig(config);
    }

    /**
     * Opens (or reopens when `closed`/`failed`, or `force_closed` in force mode) a single-bug
     * analysis window. Enforces re-entry guards, optional ZenTao terminal-status pre-checks,
     * isolated branch + worktree + VS Code workspace provisioning, `BugLog/<bugId>/<Date-Time>/`,
     * initial agent prompt execution, and subprocess shutdown while keeping the worktree active.
     */
    openSession(
        bugIdInput: BugId | number,
        options?: Omit<OpenSessionOptions, 'skipIfZenTaoTerminal'> & {
            skipIfZenTaoTerminal?: false | undefined;
        },
    ): Promise<ActiveOpenSessionResult>;
    openSession(bugIdInput: BugId | number, options: OpenSessionOptions): Promise<OpenSessionResult>;
    async openSession(
        bugIdInput: BugId | number,
        options: OpenSessionOptions = {},
    ): Promise<OpenSessionResult> {
        const bugId = toBugId(bugIdInput, 'bugId');
        const mode = options.mode ?? 'normal';
        const isForceMode = mode === 'force';

        if (isForceMode) {
            const current = this.config.store.getSession(bugId);
            if (current?.status === 'analyzing') {
                throw SessionError.state(
                    `Bug session ${bugId} is currently analyzing and cannot be force-opened`,
                    bugId,
                );
            }
        }

        const { signal, unregister } = this.registerAbortController(bugId, options.signal);

        try {
            return await this.withBugLock(bugId, async () => {
                this.throwIfAborted(signal, bugId);

                const existing = this.config.store.getSession(bugId);
                if (isForceMode) {
                    if (existing?.status === 'analyzing') {
                        throw SessionError.state(
                            `Bug session ${bugId} is currently analyzing and cannot be force-opened`,
                            bugId,
                        );
                    }
                    if (existing?.status === 'active' || existing?.status === 'force') {
                        const promoted = this.config.store.promoteToForce(
                            bugId,
                            this.config.now().toISOString(),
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
                if (!isForceMode && options.skipIfZenTaoTerminal) {
                    preFetchedDetail = await this.config.zentao.getBugDetail(bugId, { signal });
                    this.throwIfAborted(signal, bugId);

                    if (
                        preFetchedDetail.bug.status === 'closed' ||
                        preFetchedDetail.bug.status === 'resolved'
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
                const branchName = this.config.formatBranchName(bugId);
                const worktreePath = path.resolve(
                    this.config.worktreeRootDir,
                    this.config.formatWorktreeDirName(bugId),
                );

                const claim = this.config.store.claimForOpen({
                    bugId,
                    title: preFetchedDetail?.bug.title ?? `Bug #${bugId}`,
                    triggerSource: source,
                    trackAssigntome,
                    provider: this.config.agent.provider,
                    branchName,
                    worktreePath,
                    allowForceReopen: isForceMode,
                    now: this.config.now().toISOString(),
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
                    await restoreArchivedBugLogDirectory(this.config.repoPath, bugId);
                    const startPoint = options.startPoint ?? this.config.startPoint;
                    const provisionedWorktreePath = await provisionBugWorktree(
                        {
                            repoPath: this.config.repoPath,
                            worktreeRootDir: this.config.worktreeRootDir,
                            workspaceFilePath: this.config.workspaceFilePath,
                            bugId,
                            worktreePath,
                            branchName,
                            startPoint,
                            signal,
                            withRepoLock: (task) => this.withRepoLock(task),
                            lastFetchAtByRef: this.lastFetchAtByRef,
                            now: this.config.now,
                        },
                        provisionState,
                    );

                    const detail =
                        preFetchedDetail ??
                        (await this.config.zentao.getBugDetail(bugId, { signal }));
                    this.throwIfAborted(signal, bugId);

                    await updateWorkspaceFolderTitle(
                        this.config.workspaceFilePath,
                        provisionedWorktreePath,
                        bugId,
                        detail,
                    );

                    const bugLog = await prepareBugLogDirectory({
                        worktreePath: provisionedWorktreePath,
                        bugId,
                        detail,
                        zentao: this.config.zentao,
                        now: this.config.now(),
                        signal,
                    });

                    const persistentBugLogDir = await realpath(bugLog.bugLogDir).catch(
                        () => bugLog.bugLogDir,
                    );

                    this.throwIfAborted(signal, bugId);
                    this.config.store.updateProvisionedDetails(bugId, {
                        title: detail.bug.title,
                        zentaoStatus: detail.bug.status,
                        ...(detail.bug.assignedTo !== undefined && {
                            assignedTo: detail.bug.assignedTo,
                        }),
                        bugLogDir: persistentBugLogDir,
                        now: this.config.now().toISOString(),
                    });

                    this.throwIfAborted(signal, bugId);
                    client = this.config.createAgentClient(provisionedWorktreePath, {
                        bugId,
                        bugTitle: detail.bug.title,
                        ...(options.replyTarget !== undefined && { replyTarget: options.replyTarget }),
                        signal: turnSignal,
                    });
                    await client.connect();
                    this.throwIfAborted(signal, bugId);
                    const acpSession = await client.newSession({
                        cwd: provisionedWorktreePath,
                        ...(this.config.mcpServers !== undefined && {
                            mcpServers: this.config.mcpServers,
                        }),
                    });

                    const promptText =
                        options.initialPrompt ??
                        this.config.buildInitialPrompt({
                            bugId,
                            detail,
                            worktreePath: provisionedWorktreePath,
                            bugLogDir: bugLog.bugLogDir,
                            downloadedFiles: bugLog.downloadedFiles,
                            bugLog,
                        });

                    const promptResult = await acpSession.prompt(promptText, {
                        timeoutMs: this.config.promptTimeoutMs,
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

                    this.throwIfAborted(signal, bugId);
                    const normalizedReportText =
                        extractFinalResponseFromPromptResult(promptResult) ||
                        promptResult.text.trim();
                    if (normalizedReportText.length > 0) {
                        await writeBugReportMarkdown({
                            bugLogDir: persistentBugLogDir,
                            bugId,
                            title: detail.bug.title,
                            reportText: normalizedReportText,
                            stopReason: promptResult.stopReason,
                            createdAt: this.config.now(),
                        }).catch((reportErr: unknown) => {
                            log.warn(
                                `Failed writing report.md for bug ${bugId} in ${persistentBugLogDir}: ${String(reportErr)}`,
                            );
                        });
                    }

                    const activeSession = this.config.store.markActive(bugId, {
                        agentSessionId: acpSession.sessionId,
                        status: isForceMode ? 'force' : 'active',
                        summary: normalizedReportText,
                        initialStopReason: promptResult.stopReason,
                        now: this.config.now().toISOString(),
                    });

                    return {
                        action: claim.isReopen ? 'reopened' : 'opened',
                        session: activeSession,
                        promptResult,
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
                            repoPath: this.config.repoPath,
                            workspaceFilePath: this.config.workspaceFilePath,
                            bugId,
                            branchName,
                            withRepoLock: (task) => this.withRepoLock(task),
                        },
                        provisionState,
                    );

                    const normalized = this.normalizeRunError(
                        err,
                        signal,
                        bugId,
                        `Failed to open session for bug ${bugId}`,
                    );

                    this.config.store.markFailed(bugId, {
                        errorMessage: normalized.message,
                        clearWorkspacePaths: true,
                        now: this.config.now().toISOString(),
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

    /**
     * Force-opens or promotes a bug session into `'force'` mode, rejecting `'analyzing'` bugs,
     * promoting `'active'` in-place, and reopening `'closed' | 'force_closed' | 'failed'` or cold
     * bugs regardless of ZenTao terminal status.
     */
    async forceOpenSession(
        bugIdInput: BugId | number,
        options: Omit<OpenSessionOptions, 'mode' | 'skipIfZenTaoTerminal'> = {},
    ): Promise<ActiveOpenSessionResult> {
        return this.openSession(bugIdInput, {
            ...options,
            mode: 'force',
            skipIfZenTaoTerminal: false,
        });
    }

    /**
     * Executes a follow-up prompt against an `'active'` or `'force'` bug session, serialized per `bugId`.
     * Spawns a fresh `AgentClient` so updated CLI binaries are picked up automatically,
     * resuming via `loadSession` when advertised or falling back to `newSession` with summary context.
     */
    async promptSession(
        bugIdInput: BugId | number,
        prompt: string,
        options: PromptSessionOptions = {},
    ): Promise<PromptSessionResult> {
        const bugId = toBugId(bugIdInput, 'bugId');
        if (typeof prompt !== 'string' || prompt.trim().length === 0) {
            throw SessionError.validation('prompt must be a non-empty string', bugId);
        }

        const { signal, unregister } = this.registerAbortController(bugId, options.signal);

        try {
            return await this.withBugLock(bugId, async () => {
                this.throwIfAborted(signal, bugId);

                const session = this.config.store.getSession(bugId);
                if (!session) {
                    throw SessionError.notFound(`Bug session ${bugId} does not exist`, bugId);
                }
                if (session.status !== 'active' && session.status !== 'force') {
                    throw SessionError.state(
                        `Bug session ${bugId} is '${session.status}', expected 'active' or 'force'`,
                        bugId,
                    );
                }
                if (!session.worktreePath) {
                    throw SessionError.state(
                        `Bug session ${bugId} has no active worktreePath`,
                        bugId,
                    );
                }

                const mode: PromptSessionMode = options.mode ?? 'follow_up';
                const timeoutMs = options.timeoutMs ?? this.config.promptTimeoutMs;
                if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
                    throw SessionError.validation(
                        'timeoutMs must be a positive finite number',
                        bugId,
                    );
                }

                const worktreePath = session.worktreePath;
                const turnController = new AbortController();
                const turnSignal = AbortSignal.any([signal, turnController.signal]);
                const client = this.config.createAgentClient(worktreePath, {
                    bugId,
                    bugTitle: session.title,
                    ...(options.replyTarget !== undefined && { replyTarget: options.replyTarget }),
                    signal: turnSignal,
                });

                try {
                    await client.connect();
                    this.throwIfAborted(signal, bugId);

                    let acpSession: SessionAgentSession | undefined;
                    let resumedVia: 'loadSession' | 'newSessionFallback' = 'newSessionFallback';

                    const canLoad =
                        client.getCapabilities()?.loadSession === true &&
                        session.agentSessionId !== undefined;

                    if (canLoad && session.agentSessionId !== undefined) {
                        try {
                            acpSession = await client.loadSession({
                                sessionId: session.agentSessionId,
                                cwd: worktreePath,
                                ...(this.config.mcpServers !== undefined && {
                                    mcpServers: this.config.mcpServers,
                                }),
                            });
                            resumedVia = 'loadSession';
                        } catch (loadErr) {
                            log.warn(
                                `loadSession failed for bug ${bugId} (${session.agentSessionId}), falling back to newSession: ${String(loadErr)}`,
                            );
                        }
                    }

                    this.throwIfAborted(signal, bugId);
                    if (!acpSession) {
                        acpSession = await client.newSession({
                            cwd: worktreePath,
                            ...(this.config.mcpServers !== undefined && {
                                mcpServers: this.config.mcpServers,
                            }),
                        });
                        resumedVia = 'newSessionFallback';
                    }

                    const finalPrompt =
                        resumedVia === 'loadSession'
                            ? prompt
                            : this.config.buildFallbackPrompt({ session, userPrompt: prompt });

                    const promptResult = await acpSession.prompt(finalPrompt, {
                        timeoutMs,
                        signal: turnSignal,
                    });
                    if (promptResult.stopReason !== 'end_turn') {
                        log.warn(
                            `Prompt turn for bug ${bugId} finished with stopReason=${promptResult.stopReason}`,
                        );
                    } else {
                        log.debug(
                            `Prompt turn for bug ${bugId} finished (stopReason=end_turn, chars=${promptResult.text.length})`,
                        );
                    }

                    this.throwIfAborted(signal, bugId);
                    const normalizedAnswer =
                        extractFinalResponseFromPromptResult(promptResult) ||
                        promptResult.text.trim();
                    const isResumingInterruptedReport =
                        mode === 'resume_analysis' &&
                        session.initialStopReason !== undefined &&
                        session.initialStopReason !== 'end_turn';

                    if (
                        isResumingInterruptedReport &&
                        session.bugLogDir &&
                        normalizedAnswer.length > 0
                    ) {
                        await writeBugReportMarkdown({
                            bugLogDir: session.bugLogDir,
                            bugId,
                            title: session.title,
                            reportText: normalizedAnswer,
                            stopReason: promptResult.stopReason,
                            createdAt: this.config.now(),
                        }).catch((reportErr: unknown) => {
                            log.warn(
                                `Failed updating report.md after resume for bug ${bugId} in ${session.bugLogDir}: ${String(reportErr)}`,
                            );
                        });
                    }

                    const updated = this.config.store.updateTurnResult(bugId, {
                        agentSessionId: acpSession.sessionId,
                        ...(isResumingInterruptedReport && normalizedAnswer.length > 0
                            ? {
                                  summary: normalizedAnswer,
                                  initialStopReason: promptResult.stopReason,
                              }
                            : {}),
                        now: this.config.now().toISOString(),
                    });

                    return {
                        session: updated,
                        promptResult,
                        resumedVia,
                        mode,
                    };
                } catch (err) {
                    if (
                        err instanceof AgentError &&
                        err.kind === 'timeout' &&
                        !turnController.signal.aborted
                    ) {
                        turnController.abort(err);
                    }
                    throw this.normalizeRunError(
                        err,
                        signal,
                        bugId,
                        `Failed to prompt session for bug ${bugId}`,
                    );
                } finally {
                    if (!turnController.signal.aborted) {
                        turnController.abort();
                    }
                    await client.close().catch((closeErr: unknown) => {
                        log.warn(
                            `Failed closing AgentClient for bug ${bugId}: ${String(closeErr)}`,
                        );
                    });
                }
            });
        } finally {
            unregister();
        }
    }

    /**
     * Tears down the VS Code workspace folder, Git worktree, and analysis branch for `bugId`
     * and transitions the stored session to `'closed'` or `'force_closed'`.
     * When `abortInFlight` is enabled, cancels any active `openSession`/`promptSession` for `bugId`
     * before acquiring the lock.
     */
    async closeSession(
        bugIdInput: BugId | number,
        options: CloseSessionOptions = {},
    ): Promise<CloseSessionResult> {
        const bugId = toBugId(bugIdInput, 'bugId');
        const targetStatus = options.mode ?? 'closed';
        const abortedCount = options.abortInFlight ? this.abortInFlight(bugId) : 0;

        return this.withBugLock(bugId, async () => {
            const session = this.config.store.getSession(bugId);
            if (!session) {
                if (abortedCount > 0) {
                    return { closed: true, abortedInFlight: true };
                }
                return { closed: false };
            }
            if (session.status === targetStatus) {
                return {
                    closed: false,
                    ...(abortedCount > 0 && { abortedInFlight: true }),
                    session,
                };
            }

            await teardownBugWorktree({
                repoPath: this.config.repoPath,
                workspaceFilePath: this.config.workspaceFilePath,
                bugId,
                worktreePath: session.worktreePath,
                branchName: session.branchName,
                withRepoLock: (task) => this.withRepoLock(task),
            });

            const closedSession = this.config.store.markClosed(bugId, {
                status: targetStatus,
                ...(options.zentaoStatus !== undefined && { zentaoStatus: options.zentaoStatus }),
                ...(options.assignedTo !== undefined && { assignedTo: options.assignedTo }),
                now: this.config.now().toISOString(),
            });

            await archiveBugLogDirectory(this.config.repoPath, bugId).catch((archErr: unknown) => {
                log.warn(`Failed archiving BugLog for bug ${bugId}: ${String(archErr)}`);
            });

            return {
                closed: true,
                ...(abortedCount > 0 && { abortedInFlight: true }),
                session: closedSession,
            };
        });
    }

    /**
     * Scans SQLite on startup for orphaned `'analyzing'` sessions left by a previous unclean
     * shutdown, cleans up leftover worktrees/branches/workspace entries, and marks them `'failed'`.
     */
    async recoverInterruptedSessions(): Promise<BugSessionRecord[]> {
        const staleAnalyzing = this.config.store.listSessions({ status: 'analyzing' });
        const recovered: BugSessionRecord[] = [];

        for (const stale of staleAnalyzing) {
            const updated = await this.withBugLock(stale.bugId, async () => {
                const latest = this.config.store.getSession(stale.bugId);
                if (!latest || latest.status !== 'analyzing') {
                    return undefined;
                }
                try {
                    await teardownBugWorktree({
                        repoPath: this.config.repoPath,
                        workspaceFilePath: this.config.workspaceFilePath,
                        bugId: latest.bugId,
                        worktreePath: latest.worktreePath,
                        branchName: latest.branchName,
                        withRepoLock: (task) => this.withRepoLock(task),
                    });
                } catch (teardownErr) {
                    log.warn(
                        `Worktree teardown warning during startup recovery for bug ${latest.bugId}: ${String(teardownErr)}`,
                    );
                }

                return this.config.store.markFailed(latest.bugId, {
                    errorMessage:
                        'Session interrupted while analyzing before previous shutdown; recovered to failed on startup',
                    clearWorkspacePaths: true,
                    now: this.config.now().toISOString(),
                });
            });
            if (updated) {
                recovered.push(updated);
            }
        }

        return recovered;
    }

    /**
     * Immediately interrupts any in-flight run for `bugId`, tears down remaining workspace/Git
     * resources, and marks the session `'force_closed'` so background ZenTao sync ignores it.
     */
    async forceCloseSession(bugIdInput: BugId | number): Promise<CloseSessionResult> {
        return this.closeSession(bugIdInput, {
            mode: 'force_closed',
            abortInFlight: true,
        });
    }

    /**
     * Synchronizes local sessions against ZenTao `assigntome` bugs:
     * - Opens or reopens bugs present in `getAllBugs()` unless already `analyzing` or `active`.
     * - For `active` sessions absent from `getAllBugs()`, verifies current state via `getBugDetail`
     *   and runs `closeSession` when closed, resolved, or reassigned away.
     */
    async syncWithZenTao(options: SyncWithZenTaoOptions = {}): Promise<SyncResult> {
        return syncZenTaoSessions(
            {
                zentao: this.config.zentao,
                store: this.config.store,
                openSession: (bugId, openOptions) => this.openSession(bugId, openOptions),
                closeSession: (bugId, closeOptions) => this.closeSession(bugId, closeOptions),
            },
            options,
        );
    }

    private registerAbortController(
        bugId: number,
        externalSignal?: AbortSignal | undefined,
    ): { signal: AbortSignal; unregister: () => void } {
        const controller = new AbortController();
        let set = this.inFlightControllers.get(bugId);
        if (!set) {
            set = new Set<AbortController>();
            this.inFlightControllers.set(bugId, set);
        }
        set.add(controller);

        const signal =
            externalSignal !== undefined
                ? AbortSignal.any([controller.signal, externalSignal])
                : controller.signal;

        return {
            signal,
            unregister: () => {
                const registered = this.inFlightControllers.get(bugId);
                if (!registered) {
                    return;
                }
                registered.delete(controller);
                if (registered.size === 0) {
                    this.inFlightControllers.delete(bugId);
                }
            },
        };
    }

    private abortInFlight(bugId: number): number {
        const controllers = this.inFlightControllers.get(bugId);
        if (!controllers || controllers.size === 0) {
            return 0;
        }
        const snapshot = [...controllers];
        for (const controller of snapshot) {
            if (!controller.signal.aborted) {
                controller.abort(
                    SessionError.aborted(`Session operation aborted for bug ${bugId}`, bugId),
                );
            }
        }
        return snapshot.length;
    }

    private throwIfAborted(signal: AbortSignal, bugId: BugId): void {
        if (signal.aborted) {
            throw SessionError.aborted(`Session operation aborted for bug ${bugId}`, bugId);
        }
    }

    private normalizeRunError(
        err: unknown,
        signal: AbortSignal,
        bugId: BugId,
        prefix: string,
    ): SessionError {
        if (err instanceof SessionError && err.kind === 'aborted') {
            return err;
        }
        if (signal.aborted) {
            return SessionError.aborted(`Session operation aborted for bug ${bugId}`, bugId, err);
        }
        return SessionError.fromError(err, { bugId, prefix });
    }

    private withBugLock<T>(bugId: number, task: () => Promise<T>): Promise<T> {
        return this.withLock(`bug:${bugId}`, task);
    }

    private withRepoLock<T>(task: () => Promise<T>): Promise<T> {
        return this.withLock('repo', task);
    }

    private async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tail = previous.then(
            () => current,
            () => current,
        );
        this.locks.set(key, tail);

        await previous.catch(() => undefined);
        try {
            return await task();
        } finally {
            release();
            if (this.locks.get(key) === tail) {
                this.locks.delete(key);
            }
        }
    }
}
