import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AgentClient } from '../agent';
import {
    GitError,
    addWorktree,
    addWorkspaceFolder,
    deleteBranch,
    getCommonDir,
    logger,
    pruneWorktrees,
    removeWorktree,
    removeWorkspaceFolder,
} from '../utils';
import { type BugId, type ZenTaoBugDetailData, type ZenTaoBugListItem, toBugId } from '../zentao';
import {
    linkBugLogToWorktree,
    prepareBugLogDirectory,
    writeBugReportMarkdown,
} from './bugLog';
import { extractFinalResponseFromPromptResult } from './reportFormat';
import { SessionError } from './errors/SessionError';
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
    type PollerOpenNotificationOutcome,
    type PromptSessionOptions,
    type PromptSessionResult,
    type SessionAgentClient,
    type SessionAgentSession,
    type SessionConfig,
    type SyncResult,
} from './types/SessionTypes';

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

async function ensureBugLogGitExcluded(repoPath: string): Promise<void> {
    try {
        const commonDir = await getCommonDir(repoPath);
        const infoDir = path.join(commonDir, 'info');
        const excludePath = path.join(infoDir, 'exclude');
        await mkdir(infoDir, { recursive: true });

        let content = '';
        try {
            content = await readFile(excludePath, 'utf8');
        } catch (err) {
            const errno = (err as { code?: unknown } | null)?.code;
            if (errno !== 'ENOENT') {
                throw err;
            }
        }

        const existingLines = content.split(/\r?\n/).map((line) => line.trim());
        if (
            existingLines.includes('/BugLog') ||
            existingLines.includes('BugLog') ||
            existingLines.includes('BugLog/')
        ) {
            return;
        }

        const prefix = content.length === 0 || content.endsWith('\n') ? '' : '\n';
        await writeFile(excludePath, `${content}${prefix}/BugLog\n`, 'utf8');
    } catch (err) {
        log.debug(`Skipping .git/info/exclude update for ${repoPath}: ${String(err)}`);
    }
}

function formatWorkspaceFolderName(bugId: BugId, detail?: ZenTaoBugDetailData): string {
    if (!detail) {
        return `Bug#${bugId}`;
    }
    const productSuffix = detail.bug.product !== undefined ? `[P${detail.bug.product}]` : '';
    return `Bug#${bugId}${productSuffix}: ${detail.bug.title}`;
}

function defaultInitialPrompt(ctx: InitialPromptContext): string {
    const fileLines =
        ctx.downloadedFiles.length > 0
            ? ctx.downloadedFiles.map((filePath) => `- ${filePath}`).join('\n')
            : '(no attachments)';
    const logcatLines: string[] = [];
    if (ctx.bugLog) {
        for (const archive of ctx.bugLog.extractedArchives) {
            for (const lc of archive.logcatDirs) {
                const span =
                    lc.timestamps.wallClockStart && lc.timestamps.wallClockEnd
                        ? ` (${lc.timestamps.wallClockStart} ~ ${lc.timestamps.wallClockEnd}, ${lc.fileCount} files)`
                        : ` (${lc.fileCount} files)`;
                logcatLines.push(`- ${lc.tmpDir}${span}`);
            }
        }
    }

    const sections: string[] = [
        `Analyze ZenTao Bug #${ctx.bugId}: ${ctx.detail.bug.title}`,
        `Status: ${ctx.detail.bug.status}`,
        `Working directory: ${ctx.worktreePath}`,
        `BugLog directory: ${ctx.bugLogDir}`,
        `Summary markdown (READ THIS FIRST): ${path.join(ctx.bugLogDir, 'bug.md')}`,
        `Raw JSON detail: ${path.join(ctx.bugLogDir, 'bug.json')}`,
        'Downloaded attachments:',
        fileLines,
    ];

    if (logcatLines.length > 0) {
        sections.push('Consolidated logcat tmp directories:', ...logcatLines);
    }

    sections.push(
        '',
        'Instructions:',
        '1. Read bug.md first to understand the bug summary, circulation actions, inline screenshots (./media/), and extracted log paths.',
        '2. For large logs (especially timestamped files under logcat/tmp/), DO NOT read entire log directories or giant files into context; pick only timestamped .log files around the fault time or filter with grep/rg.',
        '3. Prefer built-in read/grep/glob/list tools whenever possible. When using shell commands, run ONLY simple read-only commands (ls, grep, rg, head, tail, sed -n \'<start>,<end>p\', find, git log/show/diff/status/blame) joined by &&, ;, ||, or |. NEVER use for/while loops, subshells, $(), backticks, or output redirection to files (only 2>/dev/null and 2>&1 are permitted), otherwise the permission guard will reject the command and abort the turn.',
        '4. Stay strictly read-only: NEVER call write/edit tools or attempt to create report.md directly. Return your structured report directly as your reply; BugRCA will automatically persist it to report.md and deliver it to Feishu.',
        '5. Output ALL text in ultra-simple, concise Simplified Chinese ONLY (both this report and all future Q&A go straight to Feishu cards). Do NOT emit English/Chinese step narration during tool calls, and NEVER use backticks (single or triple), fenced code blocks, Markdown tables, or horizontal rules (---) — write filenames, paths, and symbol names as plain text (e.g. file.cpp:123 func()). Start directly with "## 结论摘要" using ONLY ONE short plain sentence (<= 50 chars, e.g. "程序崩溃：STC 不通（SPI 首次 CTS 超时）。", no file paths/line numbers/disclaimers/bullet lists inside the summary), then put concise key bullets (2-4 items per section) under "## 关键证据" ("### 日志证据" & "### 源码定位"), "## 排查链路还原", "## 修复建议", and optional "## 待确认项". For all subsequent follow-up Q&A in this session, keep answers strictly to 1-2 short plain sentences (<= 60 chars) unless the user asks for details.',
    );

    return sections.join('\n');
}

function defaultFallbackPrompt(ctx: FallbackPromptContext): string {
    const parts: string[] = [
        `Continuing analysis for ZenTao Bug #${ctx.session.bugId}: ${ctx.session.title}`,
    ];
    if (ctx.session.bugLogDir) {
        parts.push(`BugLog directory: ${ctx.session.bugLogDir}`);
    }
    if (ctx.session.summary) {
        parts.push(`Previous analysis summary:\n${ctx.session.summary}`);
    }
    parts.push(`User follow-up:\n${ctx.userPrompt}`);
    parts.push(
        'Output requirements: Reply directly in ultra-short Simplified Chinese ONLY (1-2 concise plain sentences, ideally <= 60 chars; straight to the point without repeating prior analysis or listing unrequested details unless explicitly asked). Do NOT emit tool step narration, backticks (single or triple), fenced code blocks, Markdown tables, or horizontal rules — write all filenames, paths, and symbols as plain text.',
    );
    return parts.join('\n\n');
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
    promptTimeoutMs: number | undefined;
    mcpServers: SessionConfig['mcpServers'];
}

function resolveSessionConfig(config: SessionConfig): ResolvedSessionConfig {
    const repoPath = validateAbsolutePath(config.repoPath, 'repoPath');
    const worktreeRootDir = validateAbsolutePath(config.worktreeRootDir, 'worktreeRootDir');
    const workspaceFilePath = validateAbsolutePath(config.workspaceFilePath, 'workspaceFilePath');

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
        promptTimeoutMs: config.promptTimeoutMs,
        mcpServers: config.mcpServers,
    };
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    signal: AbortSignal | undefined,
    onAborted: () => Error,
    worker: (item: T) => Promise<R>,
): Promise<R[]> {
    if (items.length === 0) {
        return [];
    }
    const results = new Array<R>(items.length);
    const workerCount = Math.min(concurrency, items.length);
    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
        while (true) {
            if (signal?.aborted) {
                throw onAborted();
            }
            const index = nextIndex;
            nextIndex += 1;
            if (index >= items.length) {
                return;
            }
            results[index] = await worker(items[index]!);
        }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return results;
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
                    preFetchedDetail = await this.config.zentao.getBugDetail(bugId);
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

                let createdWorktreePath: string | undefined;
                let addedWorkspacePath: string | undefined;
                let client: SessionAgentClient | undefined;

                try {
                    const startPoint = options.startPoint ?? this.config.startPoint;
                    const wtInfo = await this.withRepoLock(async () => {
                        this.throwIfAborted(signal, bugId);
                        await mkdir(this.config.worktreeRootDir, { recursive: true });
                        await pruneWorktrees(this.config.repoPath).catch((pruneErr: unknown) => {
                            log.debug(`pruneWorktrees before open failed: ${String(pruneErr)}`);
                        });

                        this.throwIfAborted(signal, bugId);
                        const info = await addWorktree(this.config.repoPath, {
                            path: worktreePath,
                            branch: branchName,
                            branchMode: 'reset',
                            ...(startPoint !== undefined && { startPoint }),
                            signal,
                        });
                        createdWorktreePath = info.path;

                        this.throwIfAborted(signal, bugId);
                        await ensureBugLogGitExcluded(this.config.repoPath);
                        await linkBugLogToWorktree(this.config.repoPath, info.path);
                        return info;
                    });

                    this.throwIfAborted(signal, bugId);
                    await addWorkspaceFolder(this.config.workspaceFilePath, {
                        path: wtInfo.path,
                        name: formatWorkspaceFolderName(bugId),
                    });
                    addedWorkspacePath = wtInfo.path;

                    const detail =
                        preFetchedDetail ?? (await this.config.zentao.getBugDetail(bugId));
                    this.throwIfAborted(signal, bugId);

                    await addWorkspaceFolder(this.config.workspaceFilePath, {
                        path: wtInfo.path,
                        name: formatWorkspaceFolderName(bugId, detail),
                    });

                    const bugLog = await prepareBugLogDirectory({
                        worktreePath: wtInfo.path,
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
                    client = this.config.createAgentClient(wtInfo.path, {
                        bugId,
                        bugTitle: detail.bug.title,
                        ...(options.replyTarget !== undefined && { replyTarget: options.replyTarget }),
                        signal,
                    });
                    await client.connect();
                    this.throwIfAborted(signal, bugId);
                    const acpSession = await client.newSession({
                        cwd: wtInfo.path,
                        ...(this.config.mcpServers !== undefined && {
                            mcpServers: this.config.mcpServers,
                        }),
                    });

                    const promptText =
                        options.initialPrompt ??
                        this.config.buildInitialPrompt({
                            bugId,
                            detail,
                            worktreePath: wtInfo.path,
                            bugLogDir: bugLog.bugLogDir,
                            downloadedFiles: bugLog.downloadedFiles,
                            bugLog,
                        });

                    const promptResult = await acpSession.prompt(promptText, {
                        ...(this.config.promptTimeoutMs !== undefined && {
                            timeoutMs: this.config.promptTimeoutMs,
                        }),
                        signal,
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
                    if (addedWorkspacePath !== undefined) {
                        await removeWorkspaceFolder(
                            this.config.workspaceFilePath,
                            addedWorkspacePath,
                        ).catch((wsErr: unknown) => {
                            log.warn(
                                `Rollback failed removing workspace entry for bug ${bugId}: ${String(wsErr)}`,
                            );
                        });
                    }

                    if (createdWorktreePath !== undefined) {
                        const wtPathToRemove = createdWorktreePath;
                        await this.withRepoLock(async () => {
                            await removeWorktree(this.config.repoPath, wtPathToRemove, {
                                force: true,
                            }).catch((wtErr: unknown) => {
                                if (!(wtErr instanceof GitError && wtErr.kind === 'not_found')) {
                                    log.warn(
                                        `Rollback failed removing worktree for bug ${bugId}: ${String(wtErr)}`,
                                    );
                                }
                            });
                            await deleteBranch(this.config.repoPath, branchName, {
                                force: true,
                            }).catch(() => undefined);
                        });
                    }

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

                const worktreePath = session.worktreePath;
                const client = this.config.createAgentClient(worktreePath, {
                    bugId,
                    bugTitle: session.title,
                    ...(options.replyTarget !== undefined && { replyTarget: options.replyTarget }),
                    signal,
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

                    const timeoutMs = options.timeoutMs ?? this.config.promptTimeoutMs;
                    const promptResult = await acpSession.prompt(finalPrompt, {
                        ...(timeoutMs !== undefined && { timeoutMs }),
                        signal,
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
                        options.mode === 'resume_analysis' &&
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
                    };
                } catch (err) {
                    throw this.normalizeRunError(
                        err,
                        signal,
                        bugId,
                        `Failed to prompt session for bug ${bugId}`,
                    );
                } finally {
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

            if (session.worktreePath !== undefined) {
                await removeWorkspaceFolder(this.config.workspaceFilePath, session.worktreePath);
            }

            if (session.worktreePath !== undefined || session.branchName !== undefined) {
                await this.withRepoLock(async () => {
                    if (session.worktreePath !== undefined) {
                        try {
                            await removeWorktree(this.config.repoPath, session.worktreePath, {
                                force: true,
                            });
                        } catch (err) {
                            if (err instanceof GitError && err.kind === 'not_found') {
                                await pruneWorktrees(this.config.repoPath);
                            } else {
                                throw SessionError.fromError(err, {
                                    bugId,
                                    prefix: `Failed removing worktree for bug ${bugId}`,
                                });
                            }
                        }
                    }

                    if (session.branchName !== undefined) {
                        try {
                            await deleteBranch(this.config.repoPath, session.branchName, {
                                force: true,
                            });
                        } catch (err) {
                            if (!(err instanceof GitError && err.kind === 'not_found')) {
                                throw SessionError.fromError(err, {
                                    bugId,
                                    prefix: `Failed deleting branch '${session.branchName}' for bug ${bugId}`,
                                });
                            }
                        }
                    }
                });
            }

            const closedSession = this.config.store.markClosed(bugId, {
                status: targetStatus,
                ...(options.zentaoStatus !== undefined && { zentaoStatus: options.zentaoStatus }),
                ...(options.assignedTo !== undefined && { assignedTo: options.assignedTo }),
                now: this.config.now().toISOString(),
            });

            return {
                closed: true,
                ...(abortedCount > 0 && { abortedInFlight: true }),
                session: closedSession,
            };
        });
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
    async syncWithZenTao(
        options: {
            signal?: AbortSignal | undefined;
            concurrency?: number | undefined;
            onOpenResult?:
                | ((outcome: PollerOpenNotificationOutcome) => Promise<void> | void)
                | undefined;
            onOpenError?:
                | ((info: { bugId: BugId; title: string; errorMessage: string }) => Promise<void> | void)
                | undefined;
            onClosed?:
                | ((info: {
                      session: BugSessionRecord;
                      zentaoStatus: string;
                      assignedTo?: string | undefined;
                  }) => Promise<void> | void)
                | undefined;
        } = {},
    ): Promise<SyncResult> {
        const concurrency = options.concurrency ?? 1;
        if (!Number.isInteger(concurrency) || concurrency <= 0) {
            throw SessionError.validation('concurrency must be a positive integer');
        }
        if (options.signal?.aborted) {
            throw SessionError.state('ZenTao diff-sync aborted');
        }

        let assignedList: ZenTaoBugListItem[];
        try {
            assignedList = await this.config.zentao.getAllBugs(
                options.signal !== undefined ? { signal: options.signal } : undefined,
            );
        } catch (err) {
            throw SessionError.fromError(err, {
                prefix: 'ZenTao diff-sync failed fetching assigned bugs',
            });
        }

        const assignedById = new Map<BugId, ZenTaoBugListItem>();
        for (const item of assignedList) {
            if (!assignedById.has(item.id)) {
                assignedById.set(item.id, item);
            }
        }

        const analyzingIds = new Set(
            this.config.store.listSessions({ status: 'analyzing' }).map((s) => s.bugId),
        );
        const activeSessions = this.config.store.listActiveSessions();
        const activeIds = new Set(activeSessions.map((s) => s.bugId));
        const forceIds = new Set(
            this.config.store.listSessions({ status: 'force' }).map((s) => s.bugId),
        );
        const forceClosedIds = new Set(
            this.config.store.listSessions({ status: 'force_closed' }).map((s) => s.bugId),
        );

        const result: SyncResult = {
            opened: [],
            reopened: [],
            skippedActive: [],
            closed: [],
            keptManual: [],
            errors: [],
        };

        const openTargets: ZenTaoBugListItem[] = [];
        for (const item of assignedById.values()) {
            if (options.signal?.aborted) {
                throw SessionError.state('ZenTao diff-sync aborted');
            }
            if (analyzingIds.has(item.id) || activeIds.has(item.id) || forceIds.has(item.id)) {
                result.skippedActive.push(item.id);
                continue;
            }
            if (forceClosedIds.has(item.id)) {
                continue;
            }
            openTargets.push(item);
        }

        const openOutcomes = await mapWithConcurrency(
            openTargets,
            concurrency,
            options.signal,
            () => SessionError.state('ZenTao diff-sync aborted'),
            async (item) => {
                try {
                    const outcome = await this.openSession(item.id, {
                        source: 'poller',
                        trackAssigntome: true,
                        ...(options.signal !== undefined && { signal: options.signal }),
                    });
                    if (
                        options.onOpenResult &&
                        (outcome.action === 'opened' || outcome.action === 'reopened')
                    ) {
                        try {
                            await options.onOpenResult({
                                action: outcome.action,
                                session: outcome.session,
                                ...(outcome.promptResult !== undefined && {
                                    promptResult: outcome.promptResult,
                                }),
                            });
                        } catch (notifyErr) {
                            log.warn(
                                `Poller open notification callback failed for bug ${item.id}: ${String(notifyErr)}`,
                            );
                        }
                    }
                    return { bugId: item.id, action: outcome.action };
                } catch (err) {
                    if (options.signal?.aborted) {
                        throw SessionError.state('ZenTao diff-sync aborted');
                    }
                    const errorMessage = err instanceof Error ? err.message : String(err);
                    if (options.onOpenError) {
                        try {
                            await options.onOpenError({
                                bugId: item.id,
                                title: item.title,
                                errorMessage,
                            });
                        } catch (notifyErr) {
                            log.warn(
                                `Poller error notification callback failed for bug ${item.id}: ${String(notifyErr)}`,
                            );
                        }
                    }
                    return {
                        bugId: item.id,
                        action: 'error' as const,
                        message: errorMessage,
                    };
                }
            },
        );

        for (const entry of openOutcomes) {
            if (entry.action === 'opened') {
                result.opened.push(entry.bugId);
            } else if (entry.action === 'reopened') {
                result.reopened.push(entry.bugId);
            } else if (entry.action === 'error') {
                result.errors.push({
                    bugId: entry.bugId,
                    phase: 'open',
                    message: entry.message,
                });
            } else {
                result.skippedActive.push(entry.bugId);
            }
        }

        const staleSessions = activeSessions.filter((session) => !assignedById.has(session.bugId));
        const verifyOutcomes = await mapWithConcurrency(
            staleSessions,
            concurrency,
            options.signal,
            () => SessionError.state('ZenTao diff-sync aborted'),
            async (session) => {
                let detail;
                try {
                    detail = await this.config.zentao.getBugDetail(session.bugId);
                } catch (err) {
                    if (options.signal?.aborted) {
                        throw SessionError.state('ZenTao diff-sync aborted');
                    }
                    return {
                        bugId: session.bugId,
                        outcome: 'error' as const,
                        phase: 'verify' as const,
                        message: err instanceof Error ? err.message : String(err),
                    };
                }

                const zentaoStatus = detail.bug.status;
                const currentAssignedTo = detail.bug.assignedTo;
                const isTerminalStatus = zentaoStatus === 'closed' || zentaoStatus === 'resolved';
                const isReassigned =
                    session.trackAssigntome &&
                    (zentaoStatus !== 'active' ||
                        (session.assignedTo !== undefined
                            ? currentAssignedTo !== session.assignedTo
                            : true));

                if (!isTerminalStatus && !isReassigned) {
                    return { bugId: session.bugId, outcome: 'keptManual' as const };
                }

                try {
                    const closedRes = await this.closeSession(session.bugId, {
                        zentaoStatus,
                        ...(currentAssignedTo !== undefined && { assignedTo: currentAssignedTo }),
                    });
                    if (closedRes.closed && closedRes.session && options.onClosed) {
                        try {
                            await options.onClosed({
                                session: closedRes.session,
                                zentaoStatus,
                                ...(currentAssignedTo !== undefined && {
                                    assignedTo: currentAssignedTo,
                                }),
                            });
                        } catch (notifyErr) {
                            log.warn(
                                `Poller close notification callback failed for bug ${session.bugId}: ${String(notifyErr)}`,
                            );
                        }
                    }
                    return {
                        bugId: session.bugId,
                        outcome: closedRes.closed ? ('closed' as const) : ('noop' as const),
                    };
                } catch (err) {
                    if (options.signal?.aborted) {
                        throw SessionError.state('ZenTao diff-sync aborted');
                    }
                    return {
                        bugId: session.bugId,
                        outcome: 'error' as const,
                        phase: 'close' as const,
                        message: err instanceof Error ? err.message : String(err),
                    };
                }
            },
        );

        for (const entry of verifyOutcomes) {
            if (entry.outcome === 'closed') {
                result.closed.push(entry.bugId);
            } else if (entry.outcome === 'keptManual') {
                result.keptManual.push(entry.bugId);
            } else if (entry.outcome === 'error') {
                result.errors.push({
                    bugId: entry.bugId,
                    phase: entry.phase,
                    message: entry.message,
                });
            }
        }

        return result;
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
