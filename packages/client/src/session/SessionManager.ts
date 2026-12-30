import { logger } from '@bugrca/shared';
import { type BugId, toBugId } from '../zentao';
import { archiveBugLogDirectory } from './buglog';
import {
    type ResolvedSessionConfig,
    SessionAbortRegistry,
    resolveSessionConfig,
} from './sessionAbortRegistry';
import { runOpenSession } from './sessionOpenRunner';
import { runPromptSession } from './sessionPromptRunner';
import {
    type ActiveOpenSessionResult,
    type BugSessionRecord,
    type CloseSessionOptions,
    type CloseSessionResult,
    type OpenSessionOptions,
    type OpenSessionResult,
    type PromptSessionOptions,
    type PromptSessionResult,
    type SessionConfig,
    type SyncResult,
} from './types/SessionTypes';
import { teardownBugWorktree } from './worktreeProvisioner';
import { type SyncWithZenTaoOptions, syncZenTaoSessions } from './zenTaoSync';

const log = logger.tag('SessionManager');

/**
 * Orchestrates single-bug RCA windows across SQLite persistence, Git worktrees,
 * VS Code `.code-workspace` registration, ZenTao `BugLog` materialization, and
 * on-demand ACP `AgentClient` turns.
 */
export class SessionManager {
    private readonly config: ResolvedSessionConfig;
    private readonly registry = new SessionAbortRegistry();
    private readonly lastFetchAtByRef = new Map<string, number>();

    /**
     * Creates a `SessionManager` after validating and normalizing the provided session configuration.
     *
     * @param config - Session configuration specifying repository/worktree paths, ZenTao client, store, agent settings, and prompt timeouts.
     */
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
        return runOpenSession(
            {
                config: this.config,
                registry: this.registry,
                lastFetchAtByRef: this.lastFetchAtByRef,
            },
            bugId,
            options,
        );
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
        return runPromptSession(
            { config: this.config, registry: this.registry },
            bugId,
            prompt,
            options,
        );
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
        const abortedCount = options.abortInFlight ? this.registry.abortInFlight(bugId) : 0;

        return this.registry.withBugLock(bugId, async () => {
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
                withRepoLock: (task) => this.registry.withRepoLock(task),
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
            const updated = await this.registry.withBugLock(stale.bugId, async () => {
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
                        withRepoLock: (task) => this.registry.withRepoLock(task),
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
}
