import { logger } from '@bugrca/shared';
import { type BugId, type ZenTaoBugListItem } from '../zentao';
import { SessionError } from './errors/SessionError';
import { type BugSessionStore } from './store/BugSessionStore';
import {
    type BugSessionRecord,
    type CloseSessionOptions,
    type CloseSessionResult,
    type OpenSessionOptions,
    type OpenSessionResult,
    type PollerOpenNotificationOutcome,
    type SessionZenTaoClient,
    type SyncResult,
} from './types/SessionTypes';

const log = logger.tag('zenTaoSync');

/**
 * Dependencies injected into `syncZenTaoSessions`, including ZenTao client, session store, and open/close callbacks.
 */
export interface ZenTaoSyncDeps {
    zentao: SessionZenTaoClient;
    store: BugSessionStore;
    openSession: (bugId: BugId, options: OpenSessionOptions) => Promise<OpenSessionResult>;
    closeSession: (bugId: BugId, options: CloseSessionOptions) => Promise<CloseSessionResult>;
}

/**
 * Options controlling ZenTao diff-sync concurrency, cancellation, and open/error/close notification hooks.
 */
export interface SyncWithZenTaoOptions {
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
}

/**
 * Maps `items` through an async `worker` with bounded concurrency while checking `signal` before each item.
 * Preserves input ordering in the returned array and throws the error returned by `onAborted` if cancelled.
 *
 * @param items - Input items to process.
 * @param concurrency - Maximum number of concurrent workers.
 * @param signal - Optional `AbortSignal` checked before dispatching each item.
 * @param onAborted - Factory returning the error to throw when `signal` is aborted.
 * @param worker - Async function invoked for each item.
 * @returns An array of worker results aligned with `items`.
 */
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
 * Synchronizes local sessions against ZenTao `assigntome` bugs:
 * - Opens or reopens bugs present in `getAllBugs()` unless already `analyzing`, `active`, `force`, or `force_closed`.
 * - For `active` sessions absent from `getAllBugs()`, verifies current state via `getBugDetail`
 *   and runs `closeSession` when closed, resolved, or reassigned away.
 */
export async function syncZenTaoSessions(
    deps: ZenTaoSyncDeps,
    options: SyncWithZenTaoOptions = {},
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
        assignedList = await deps.zentao.getAllBugs(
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
        deps.store.listSessions({ status: 'analyzing' }).map((s) => s.bugId),
    );
    const activeSessions = deps.store.listActiveSessions();
    const activeIds = new Set(activeSessions.map((s) => s.bugId));
    const forceIds = new Set(
        deps.store.listSessions({ status: 'force' }).map((s) => s.bugId),
    );
    const forceClosedIds = new Set(
        deps.store.listSessions({ status: 'force_closed' }).map((s) => s.bugId),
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
                const outcome = await deps.openSession(item.id, {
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
                            ...(outcome.reportChange !== undefined && {
                                reportChange: outcome.reportChange,
                            }),
                            ...(outcome.reportMarkdown !== undefined && {
                                reportMarkdown: outcome.reportMarkdown,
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
                detail = await deps.zentao.getBugDetail(
                    session.bugId,
                    options.signal !== undefined ? { signal: options.signal } : undefined,
                );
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
                const closedRes = await deps.closeSession(session.bugId, {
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
