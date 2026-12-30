import { type StorageClient } from '@bugrca/shared';
import { type BugId, toBugId } from '../../zentao';
import { SessionError } from '../errors/SessionError';
import { type BugSessionRecord } from '../types/SessionTypes';
import { normalizeNonEmptyText, parseBugSessionRow } from './parsers';
import {
    type ClaimSessionInput,
    type ClaimSessionResult,
    type MarkSessionActiveInput,
    type MarkSessionClosedInput,
    type MarkSessionFailedInput,
    type PromoteToForceResult,
    type UpdateProvisionedDetailsInput,
    type UpdateTurnResultInput,
} from './types';

/**
 * Fetches a bug session row by `bugId` and throws a `notFound` `SessionError` if it does not exist.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Validated bug identifier to fetch.
 * @returns The existing `BugSessionRecord`.
 */
function requireSession(store: StorageClient, bugId: BugId): BugSessionRecord {
    const record = store.queryOne('bug_sessions', parseBugSessionRow, { bug_id: bugId });
    if (!record) {
        throw SessionError.notFound(`Bug session ${bugId} not found`, bugId);
    }
    return record;
}

/**
 * Atomically claims a bug session slot in `'analyzing'` status for opening or reopening a bug.
 * Rejects claims without modifying the row when the session is already `'analyzing'`, `'active'`, `'force'`, or `'force_closed'` (unless `allowForceReopen` is `true`).
 *
 * @param store - SQLite storage client bound to the session database.
 * @param input - Session claim parameters including `bugId`, workspace paths, provider, and reopen flags.
 * @returns A `ClaimSessionResult` indicating whether the claim succeeded, whether it was a reopen, and the current `BugSessionRecord`.
 */
export function claimSessionForOpen(
    store: StorageClient,
    input: ClaimSessionInput,
): ClaimSessionResult {
    const validBugId = toBugId(input.bugId, 'bugId');
    const title = normalizeNonEmptyText(input.title, 'title');
    const provider = normalizeNonEmptyText(input.provider, 'provider');
    const branchName = normalizeNonEmptyText(input.branchName, 'branchName');
    const worktreePath = normalizeNonEmptyText(input.worktreePath, 'worktreePath');
    const now = input.now ?? new Date().toISOString();

    return store.transaction(() => {
        const existing = store.queryOne('bug_sessions', parseBugSessionRow, {
            bug_id: validBugId,
        });

        if (existing) {
            const blockedByActive =
                existing.status === 'analyzing' ||
                existing.status === 'active' ||
                existing.status === 'force';
            const blockedByForceClosed =
                existing.status === 'force_closed' && input.allowForceReopen !== true;

            if (blockedByActive || blockedByForceClosed) {
                return { claimed: false, session: existing };
            }

            store.update(
                'bug_sessions',
                {
                    title,
                    status: 'analyzing',
                    trigger_source: input.triggerSource,
                    track_assigntome: input.trackAssigntome ? 1 : 0,
                    zentao_status: null,
                    assigned_to: null,
                    provider,
                    agent_session_id: null,
                    branch_name: branchName,
                    worktree_path: worktreePath,
                    bug_log_dir: null,
                    summary: null,
                    initial_stop_reason: null,
                    error_message: null,
                    updated_at: now,
                    closed_at: null,
                },
                { bug_id: validBugId },
            );

            const updated = store.queryOne('bug_sessions', parseBugSessionRow, {
                bug_id: validBugId,
            });
            if (!updated) {
                throw SessionError.state(
                    `Session disappeared during reopen claim for bug ${validBugId}`,
                    validBugId,
                );
            }
            return { claimed: true, isReopen: true, session: updated };
        }

        store.insert('bug_sessions', {
            bug_id: validBugId,
            title,
            status: 'analyzing',
            trigger_source: input.triggerSource,
            track_assigntome: input.trackAssigntome ? 1 : 0,
            zentao_status: null,
            assigned_to: null,
            provider,
            agent_session_id: null,
            branch_name: branchName,
            worktree_path: worktreePath,
            bug_log_dir: null,
            summary: null,
            initial_stop_reason: null,
            error_message: null,
            created_at: now,
            updated_at: now,
            closed_at: null,
        });

        const created = store.queryOne('bug_sessions', parseBugSessionRow, {
            bug_id: validBugId,
        });
        if (!created) {
            throw SessionError.state(
                `Session failed to persist during claim for bug ${validBugId}`,
                validBugId,
            );
        }
        return { claimed: true, isReopen: false, session: created };
    });
}

/**
 * Updates provisioned ZenTao metadata and `bug_log_dir` on an existing bug session row.
 * Throws a `notFound` `SessionError` if no row exists for `bugId`.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Bug identifier of the session to update.
 * @param input - Optional fields to update (`title`, `zentaoStatus`, `assignedTo`, `bugLogDir`, and `now`).
 * @returns The updated `BugSessionRecord`.
 */
export function updateSessionProvisionedDetails(
    store: StorageClient,
    bugId: BugId | number,
    input: UpdateProvisionedDetailsInput,
): BugSessionRecord {
    const validBugId = toBugId(bugId, 'bugId');
    const now = input.now ?? new Date().toISOString();
    const updates: Record<string, string | null> = { updated_at: now };

    if (input.title !== undefined) {
        updates['title'] = normalizeNonEmptyText(input.title, 'title');
    }
    if (input.zentaoStatus !== undefined) {
        updates['zentao_status'] = input.zentaoStatus;
    }
    if (input.assignedTo !== undefined) {
        updates['assigned_to'] = input.assignedTo;
    }
    if (input.bugLogDir !== undefined) {
        updates['bug_log_dir'] = normalizeNonEmptyText(input.bugLogDir, 'bugLogDir');
    }

    const affected = store.update('bug_sessions', updates, { bug_id: validBugId });
    if (Number(affected) === 0) {
        throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
    }
    return requireSession(store, validBugId);
}

/**
 * Transitions a bug session to `'active'` (or `'force'`) and records its ACP `agentSessionId`, optional summary, and initial stop reason.
 * Clears any previous `error_message` and throws a `notFound` `SessionError` if the session does not exist.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Bug identifier of the session to activate.
 * @param input - Activation details including `agentSessionId`, target `status`, optional `summary`, `initialStopReason`, and `now`.
 * @returns The updated `BugSessionRecord`.
 */
export function markSessionActive(
    store: StorageClient,
    bugId: BugId | number,
    input: MarkSessionActiveInput,
): BugSessionRecord {
    const validBugId = toBugId(bugId, 'bugId');
    const agentSessionId = normalizeNonEmptyText(input.agentSessionId, 'agentSessionId');
    const targetStatus = input.status ?? 'active';
    const now = input.now ?? new Date().toISOString();

    const affected = store.update(
        'bug_sessions',
        {
            status: targetStatus,
            agent_session_id: agentSessionId,
            summary: input.summary ?? null,
            initial_stop_reason: input.initialStopReason ?? null,
            error_message: null,
            updated_at: now,
        },
        { bug_id: validBugId },
    );
    if (Number(affected) === 0) {
        throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
    }
    return requireSession(store, validBugId);
}

/**
 * Transactionally promotes an `'active'` bug session to `'force'` mode, or returns `promoted: false` if it is already `'force'`.
 * Throws a `notFound` `SessionError` if the session is missing, or a `state` `SessionError` if its status is neither `'active'` nor `'force'`.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Bug identifier of the session to promote.
 * @param now - Optional ISO timestamp for `updated_at`; defaults to the current time.
 * @returns A `PromoteToForceResult` with `promoted` flag and the latest `BugSessionRecord`.
 */
export function promoteSessionToForce(
    store: StorageClient,
    bugId: BugId | number,
    now?: string,
): PromoteToForceResult {
    const validBugId = toBugId(bugId, 'bugId');
    const timestamp = now ?? new Date().toISOString();

    const outcome = store.transaction(() => {
        const existing = store.queryOne('bug_sessions', parseBugSessionRow, {
            bug_id: validBugId,
        });
        if (!existing) {
            return { kind: 'not_found' as const };
        }
        if (existing.status === 'force') {
            return { kind: 'already_forced' as const, session: existing };
        }
        if (existing.status !== 'active') {
            return { kind: 'invalid_state' as const, status: existing.status };
        }

        store.update('bug_sessions', { status: 'force', updated_at: timestamp }, { bug_id: validBugId });
        const updated = store.queryOne('bug_sessions', parseBugSessionRow, { bug_id: validBugId });
        if (!updated) {
            return { kind: 'not_found' as const };
        }
        return { kind: 'promoted' as const, session: updated };
    });

    if (outcome.kind === 'not_found') {
        throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
    }
    if (outcome.kind === 'invalid_state') {
        throw SessionError.state(
            `Cannot promote bug session ${validBugId} from '${outcome.status}' to 'force'`,
            validBugId,
        );
    }
    if (outcome.kind === 'already_forced') {
        return { promoted: false, session: outcome.session };
    }
    return { promoted: true, session: outcome.session };
}

/**
 * Updates a bug session after a follow-up or resume turn with any changed `agentSessionId`, `summary`, or `initialStopReason`.
 * Throws a `notFound` `SessionError` if no row exists for `bugId`.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Bug identifier of the session to update.
 * @param input - Optional turn result fields (`agentSessionId`, `summary`, `initialStopReason`, and `now`).
 * @returns The updated `BugSessionRecord`.
 */
export function updateSessionTurnResult(
    store: StorageClient,
    bugId: BugId | number,
    input: UpdateTurnResultInput,
): BugSessionRecord {
    const validBugId = toBugId(bugId, 'bugId');
    const now = input.now ?? new Date().toISOString();
    const updates: Record<string, string | null> = { updated_at: now };

    if (input.agentSessionId !== undefined) {
        updates['agent_session_id'] = normalizeNonEmptyText(input.agentSessionId, 'agentSessionId');
    }
    if (input.summary !== undefined) {
        updates['summary'] = input.summary;
    }
    if (input.initialStopReason !== undefined) {
        updates['initial_stop_reason'] = input.initialStopReason;
    }

    const affected = store.update('bug_sessions', updates, { bug_id: validBugId });
    if (Number(affected) === 0) {
        throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
    }
    return requireSession(store, validBugId);
}

/**
 * Marks a bug session as `'failed'`, records the error message, and optionally clears workspace path columns.
 * Throws a `notFound` `SessionError` if no row exists for `bugId`.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Bug identifier of the session to mark as failed.
 * @param input - Failure details including `errorMessage`, optional `clearWorkspacePaths`, and `now`.
 * @returns The updated `BugSessionRecord`.
 */
export function markSessionFailed(
    store: StorageClient,
    bugId: BugId | number,
    input: MarkSessionFailedInput,
): BugSessionRecord {
    const validBugId = toBugId(bugId, 'bugId');
    const errorMessage = normalizeNonEmptyText(input.errorMessage, 'errorMessage');
    const now = input.now ?? new Date().toISOString();

    const updates: Record<string, string | null> = {
        status: 'failed',
        error_message: errorMessage,
        updated_at: now,
    };
    if (input.clearWorkspacePaths) {
        updates['branch_name'] = null;
        updates['worktree_path'] = null;
        updates['bug_log_dir'] = null;
    }

    const affected = store.update('bug_sessions', updates, { bug_id: validBugId });
    if (Number(affected) === 0) {
        throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
    }
    return requireSession(store, validBugId);
}

/**
 * Marks a bug session as `'closed'` or `'force_closed'`, clears workspace paths and error state, and sets `closed_at`.
 * Throws a `notFound` `SessionError` if no row exists for `bugId`.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Bug identifier of the session to close.
 * @param input - Optional close options (`status`, `zentaoStatus`, `assignedTo`, and `now`).
 * @returns The updated `BugSessionRecord`.
 */
export function markSessionClosed(
    store: StorageClient,
    bugId: BugId | number,
    input: MarkSessionClosedInput = {},
): BugSessionRecord {
    const validBugId = toBugId(bugId, 'bugId');
    const targetStatus = input.status ?? 'closed';
    const now = input.now ?? new Date().toISOString();

    const updates: Record<string, string | null> = {
        status: targetStatus,
        branch_name: null,
        worktree_path: null,
        bug_log_dir: null,
        error_message: null,
        updated_at: now,
        closed_at: now,
    };
    if (input.zentaoStatus !== undefined) {
        updates['zentao_status'] = input.zentaoStatus;
    }
    if (input.assignedTo !== undefined) {
        updates['assigned_to'] = input.assignedTo;
    }

    const affected = store.update('bug_sessions', updates, { bug_id: validBugId });
    if (Number(affected) === 0) {
        throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
    }
    return requireSession(store, validBugId);
}
