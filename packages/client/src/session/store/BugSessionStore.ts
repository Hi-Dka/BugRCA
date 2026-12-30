import { type ReceiverTarget } from '@bugrca/shared';
import { StorageClient, type StorageConfig } from '@bugrca/shared';
import { type BugId, toBugId } from '../../zentao';
import {
    type BugSessionRecord,
    type BugSessionStatus,
    type CreateFeishuBindingInput,
    type FeishuBindingRecord,
} from '../types/SessionTypes';
import {
    bindSessionFeishuMessage,
    findSessionByFeishuMessageId,
    findSessionFeishuBinding,
    getSessionDefaultFeishuTarget,
    listSessionFeishuBindings,
    saveSessionDefaultFeishuTarget,
} from './feishuBindings';
import { parseBugSessionRow } from './parsers';
import { SESSION_MIGRATIONS } from './schema';
import {
    claimSessionForOpen,
    markSessionActive,
    markSessionClosed,
    markSessionFailed,
    promoteSessionToForce,
    updateSessionProvisionedDetails,
    updateSessionTurnResult,
} from './sessionOps';
import {
    type ClaimSessionInput,
    type ClaimSessionResult,
    type FindFeishuBindingQuery,
    type MarkSessionActiveInput,
    type MarkSessionClosedInput,
    type MarkSessionFailedInput,
    type PromoteToForceResult,
    type UpdateProvisionedDetailsInput,
    type UpdateTurnResultInput,
} from './types';

export * from './types';

/**
 * Persistent SQLite store for `bug_sessions` and `feishu_bindings`, extending
 * {@link StorageClient} with single-bug transactional re-entry guards.
 */
export class BugSessionStore extends StorageClient {
    /**
     * Opens the session SQLite database and applies pending `PRAGMA user_version` schema migrations.
     *
     * @param config - Optional `StorageConfig` for database path and SQLite connection options.
     */
    constructor(config?: StorageConfig) {
        super(config);
        this.migrate(SESSION_MIGRATIONS);
    }

    /**
     * Retrieves a single bug session record by `bugId`.
     *
     * @param bugId - Bug identifier to look up.
     * @returns The matching `BugSessionRecord`, or `undefined` if not found.
     */
    getSession(bugId: BugId | number): BugSessionRecord | undefined {
        const validBugId = toBugId(bugId, 'bugId');
        return this.queryOne('bug_sessions', parseBugSessionRow, { bug_id: validBugId });
    }

    /**
     * Lists bug sessions optionally filtered by status, ordered by `updated_at` descending then `bug_id` ascending.
     *
     * @param filter - Optional filter object specifying a `status` to match.
     * @returns An array of matching `BugSessionRecord` entries.
     */
    listSessions(filter: { status?: BugSessionStatus | undefined } = {}): BugSessionRecord[] {
        return this.query('bug_sessions', parseBugSessionRow, {
            ...(filter.status !== undefined && { where: { status: filter.status } }),
            orderBy: { updated_at: 'DESC', bug_id: 'ASC' },
        });
    }

    /**
     * Lists all bug sessions currently in `'active'` status.
     *
     * @returns An array of active `BugSessionRecord` entries.
     */
    listActiveSessions(): BugSessionRecord[] {
        return this.listSessions({ status: 'active' });
    }

    /**
     * Atomically claims a bug session slot for opening or reopening an analysis window.
     *
     * @param input - Claim parameters including `bugId`, title, trigger source, provider, and workspace paths.
     * @returns A `ClaimSessionResult` indicating whether the claim succeeded and the current session record.
     */
    claimForOpen(input: ClaimSessionInput): ClaimSessionResult {
        return claimSessionForOpen(this, input);
    }

    /**
     * Updates ZenTao metadata and the resolved BugLog directory on an existing bug session.
     *
     * @param bugId - Bug identifier of the session to update.
     * @param input - Provisioned detail fields to persist.
     * @returns The updated `BugSessionRecord`.
     */
    updateProvisionedDetails(
        bugId: BugId | number,
        input: UpdateProvisionedDetailsInput,
    ): BugSessionRecord {
        return updateSessionProvisionedDetails(this, bugId, input);
    }

    /**
     * Marks a claimed bug session as `'active'` or `'force'` and records its ACP session identifier and initial turn output.
     *
     * @param bugId - Bug identifier of the session to activate.
     * @param input - Activation details including `agentSessionId`, optional `status`, `summary`, and `initialStopReason`.
     * @returns The updated `BugSessionRecord`.
     */
    markActive(bugId: BugId | number, input: MarkSessionActiveInput): BugSessionRecord {
        return markSessionActive(this, bugId, input);
    }

    /**
     * Promotes an `'active'` bug session to `'force'` mode in place.
     *
     * @param bugId - Bug identifier of the session to promote.
     * @param now - Optional ISO timestamp for `updated_at`.
     * @returns A `PromoteToForceResult` indicating whether a transition occurred and the latest session record.
     */
    promoteToForce(bugId: BugId | number, now?: string): PromoteToForceResult {
        return promoteSessionToForce(this, bugId, now);
    }

    /**
     * Persists updated turn results (`agentSessionId`, `summary`, or `initialStopReason`) on a bug session.
     *
     * @param bugId - Bug identifier of the session to update.
     * @param input - Turn result fields to persist.
     * @returns The updated `BugSessionRecord`.
     */
    updateTurnResult(bugId: BugId | number, input: UpdateTurnResultInput): BugSessionRecord {
        return updateSessionTurnResult(this, bugId, input);
    }

    /**
     * Marks a bug session as `'failed'` with an error message and optional workspace path cleanup.
     *
     * @param bugId - Bug identifier of the session to mark failed.
     * @param input - Failure details including `errorMessage` and optional `clearWorkspacePaths`.
     * @returns The updated `BugSessionRecord`.
     */
    markFailed(bugId: BugId | number, input: MarkSessionFailedInput): BugSessionRecord {
        return markSessionFailed(this, bugId, input);
    }

    /**
     * Marks a bug session as `'closed'` or `'force_closed'` and clears its workspace path fields.
     *
     * @param bugId - Bug identifier of the session to close.
     * @param input - Optional close options including target `status`, `zentaoStatus`, `assignedTo`, and `now`.
     * @returns The updated `BugSessionRecord`.
     */
    markClosed(bugId: BugId | number, input: MarkSessionClosedInput = {}): BugSessionRecord {
        return markSessionClosed(this, bugId, input);
    }

    /**
     * Inserts or updates a Feishu message binding for an existing bug session.
     *
     * @param input - Feishu message binding fields and target `bugId`.
     * @param now - Optional ISO timestamp for `created_at`.
     * @returns The persisted `FeishuBindingRecord`.
     */
    bindFeishuMessage(input: CreateFeishuBindingInput, now?: string): FeishuBindingRecord {
        return bindSessionFeishuMessage(this, input, now);
    }

    /**
     * Finds a Feishu message binding by its exact `messageId`.
     *
     * @param messageId - Feishu message identifier to look up.
     * @returns The matching `FeishuBindingRecord`, or `undefined` if not found.
     */
    findByFeishuMessageId(messageId: string): FeishuBindingRecord | undefined {
        return findSessionByFeishuMessageId(this, messageId);
    }

    /**
     * Finds a Feishu message binding by `messageId`, `parentId`, `rootId`, or `threadId` in priority order.
     *
     * @param query - Binding lookup criteria.
     * @returns The matching `FeishuBindingRecord`, or `undefined` if no binding matches.
     */
    findFeishuBinding(query: FindFeishuBindingQuery): FeishuBindingRecord | undefined {
        return findSessionFeishuBinding(this, query);
    }

    /**
     * Lists all Feishu bindings associated with a bug session ordered by creation time ascending.
     *
     * @param bugId - Bug identifier whose Feishu bindings should be retrieved.
     * @returns An array of `FeishuBindingRecord` entries.
     */
    listFeishuBindingsByBugId(bugId: BugId | number): FeishuBindingRecord[] {
        return listSessionFeishuBindings(this, bugId);
    }

    /**
     * Saves the default Feishu notification receiver target in `feishu_app_state`.
     *
     * @param target - Feishu receiver target to persist.
     * @param now - Optional ISO timestamp for `updated_at`.
     */
    saveDefaultFeishuTarget(target: ReceiverTarget, now?: string): void {
        saveSessionDefaultFeishuTarget(this, target, now);
    }

    /**
     * Returns the persisted default Feishu notification receiver target, if configured and valid.
     *
     * @returns The stored `ReceiverTarget`, or `undefined` when unset or invalid.
     */
    getDefaultFeishuTarget(): ReceiverTarget | undefined {
        return getSessionDefaultFeishuTarget(this);
    }
}
