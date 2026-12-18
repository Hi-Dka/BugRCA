import { type AgentProvider } from '../../agent';
import { type ReceiverTarget } from '../../notification';
import {
    StorageClient,
    nullable,
    parseSqliteBoolean,
    type StorageConfig,
} from '../../storage';
import { asRecord, parseEnum, parseId, parseString } from '../../utils';
import { type BugId, toBugId } from '../../zentao';
import { SessionError } from '../errors/SessionError';
import {
    type BugSessionRecord,
    type BugSessionStatus,
    type CreateFeishuBindingInput,
    type FeishuBindingRecord,
    type SessionTriggerSource,
} from '../types/SessionTypes';

const SESSION_STATUSES = [
    'analyzing',
    'active',
    'force',
    'closed',
    'force_closed',
    'failed',
] as const;
const TRIGGER_SOURCES = ['poller', 'feishu', 'manual'] as const;
const AGENT_PROVIDERS = ['opencode', 'agy'] as const;

const parseNullableString = nullable(parseString);
const parseStatus = parseEnum(SESSION_STATUSES);
const parseTriggerSource = parseEnum(TRIGGER_SOURCES);
const parseProvider = parseEnum(AGENT_PROVIDERS);
const parseBugIdColumn = parseId(toBugId);

const BUG_SESSIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS bug_sessions (
    bug_id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('analyzing', 'active', 'force', 'closed', 'force_closed', 'failed')),
    trigger_source TEXT NOT NULL CHECK (trigger_source IN ('poller', 'feishu', 'manual')),
    track_assigntome INTEGER NOT NULL CHECK (track_assigntome IN (0, 1)),
    zentao_status TEXT,
    assigned_to TEXT,
    provider TEXT NOT NULL CHECK (provider IN ('opencode', 'agy')),
    agent_session_id TEXT,
    branch_name TEXT,
    worktree_path TEXT,
    bug_log_dir TEXT,
    summary TEXT,
    initial_stop_reason TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_bug_sessions_status ON bug_sessions (status);
`;

const SCHEMA_SQL = `
${BUG_SESSIONS_TABLE_SQL}

CREATE TABLE IF NOT EXISTS feishu_bindings (
    message_id TEXT PRIMARY KEY,
    root_id TEXT,
    thread_id TEXT,
    chat_id TEXT NOT NULL,
    chat_type TEXT NOT NULL,
    bug_id INTEGER NOT NULL REFERENCES bug_sessions(bug_id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feishu_bindings_root_id ON feishu_bindings (root_id);
CREATE INDEX IF NOT EXISTS idx_feishu_bindings_thread_id ON feishu_bindings (thread_id);
CREATE INDEX IF NOT EXISTS idx_feishu_bindings_bug_id ON feishu_bindings (bug_id);

CREATE TABLE IF NOT EXISTS feishu_app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
`;

const DEFAULT_FEISHU_TARGET_KEY = 'default_feishu_target';
const RECEIVER_TARGET_TYPES = ['chat_id', 'open_id', 'user_id', 'email', 'union_id'] as const;
const parseReceiverTargetType = parseEnum(RECEIVER_TARGET_TYPES);

const BUG_SESSIONS_COLUMNS = [
    'bug_id',
    'title',
    'status',
    'trigger_source',
    'track_assigntome',
    'zentao_status',
    'assigned_to',
    'provider',
    'agent_session_id',
    'branch_name',
    'worktree_path',
    'bug_log_dir',
    'summary',
    'error_message',
    'created_at',
    'updated_at',
    'closed_at',
].join(', ');

function parseBugSessionRow(raw: unknown, rowPath: string): BugSessionRecord {
    const row = asRecord(raw, rowPath);

    const record: BugSessionRecord = {
        bugId: parseBugIdColumn(row['bug_id'], `${rowPath}.bug_id`),
        title: parseString(row['title'], `${rowPath}.title`),
        status: parseStatus(row['status'], `${rowPath}.status`),
        triggerSource: parseTriggerSource(row['trigger_source'], `${rowPath}.trigger_source`),
        trackAssigntome: parseSqliteBoolean(row['track_assigntome'], `${rowPath}.track_assigntome`),
        provider: parseProvider(row['provider'], `${rowPath}.provider`),
        createdAt: parseString(row['created_at'], `${rowPath}.created_at`),
        updatedAt: parseString(row['updated_at'], `${rowPath}.updated_at`),
    };

    const zentaoStatus = parseNullableString(row['zentao_status'], `${rowPath}.zentao_status`);
    if (zentaoStatus !== null) record.zentaoStatus = zentaoStatus;

    const assignedTo = parseNullableString(row['assigned_to'], `${rowPath}.assigned_to`);
    if (assignedTo !== null) record.assignedTo = assignedTo;

    const agentSessionId = parseNullableString(
        row['agent_session_id'],
        `${rowPath}.agent_session_id`,
    );
    if (agentSessionId !== null) record.agentSessionId = agentSessionId;

    const branchName = parseNullableString(row['branch_name'], `${rowPath}.branch_name`);
    if (branchName !== null) record.branchName = branchName;

    const worktreePath = parseNullableString(row['worktree_path'], `${rowPath}.worktree_path`);
    if (worktreePath !== null) record.worktreePath = worktreePath;

    const bugLogDir = parseNullableString(row['bug_log_dir'], `${rowPath}.bug_log_dir`);
    if (bugLogDir !== null) record.bugLogDir = bugLogDir;

    const summary = parseNullableString(row['summary'], `${rowPath}.summary`);
    if (summary !== null) record.summary = summary;

    const initialStopReason = parseNullableString(
        row['initial_stop_reason'],
        `${rowPath}.initial_stop_reason`,
    );
    if (initialStopReason !== null) record.initialStopReason = initialStopReason;

    const errorMessage = parseNullableString(row['error_message'], `${rowPath}.error_message`);
    if (errorMessage !== null) record.errorMessage = errorMessage;

    const closedAt = parseNullableString(row['closed_at'], `${rowPath}.closed_at`);
    if (closedAt !== null) record.closedAt = closedAt;

    return record;
}

function parseFeishuBindingRow(raw: unknown, rowPath: string): FeishuBindingRecord {
    const row = asRecord(raw, rowPath);

    const record: FeishuBindingRecord = {
        messageId: parseString(row['message_id'], `${rowPath}.message_id`),
        chatId: parseString(row['chat_id'], `${rowPath}.chat_id`),
        chatType: parseString(row['chat_type'], `${rowPath}.chat_type`),
        bugId: parseBugIdColumn(row['bug_id'], `${rowPath}.bug_id`),
        createdAt: parseString(row['created_at'], `${rowPath}.created_at`),
    };

    const rootId = parseNullableString(row['root_id'], `${rowPath}.root_id`);
    if (rootId !== null) record.rootId = rootId;

    const threadId = parseNullableString(row['thread_id'], `${rowPath}.thread_id`);
    if (threadId !== null) record.threadId = threadId;

    return record;
}

function normalizeNonEmptyText(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw SessionError.validation(`${fieldName} must be a non-empty string`);
    }
    return value.trim();
}

export interface ClaimSessionInput {
    bugId: BugId | number;
    title: string;
    triggerSource: SessionTriggerSource;
    trackAssigntome: boolean;
    provider: AgentProvider;
    branchName: string;
    worktreePath: string;
    allowForceReopen?: boolean | undefined;
    now?: string | undefined;
}

export type ClaimSessionResult =
    | { claimed: true; isReopen: boolean; session: BugSessionRecord }
    | { claimed: false; session: BugSessionRecord };

export interface PromoteToForceResult {
    promoted: boolean;
    session: BugSessionRecord;
}

export interface UpdateProvisionedDetailsInput {
    title?: string | undefined;
    zentaoStatus?: string | undefined;
    assignedTo?: string | undefined;
    bugLogDir?: string | undefined;
    now?: string | undefined;
}

export interface MarkSessionActiveInput {
    agentSessionId: string;
    status?: 'active' | 'force' | undefined;
    summary?: string | undefined;
    initialStopReason?: string | undefined;
    now?: string | undefined;
}

export interface UpdateTurnResultInput {
    agentSessionId?: string | undefined;
    summary?: string | undefined;
    initialStopReason?: string | undefined;
    now?: string | undefined;
}

export interface MarkSessionFailedInput {
    errorMessage: string;
    clearWorkspacePaths?: boolean | undefined;
    now?: string | undefined;
}

export interface MarkSessionClosedInput {
    status?: 'closed' | 'force_closed' | undefined;
    zentaoStatus?: string | undefined;
    assignedTo?: string | undefined;
    now?: string | undefined;
}

export interface FindFeishuBindingQuery {
    messageId?: string | undefined;
    parentId?: string | undefined;
    rootId?: string | undefined;
    threadId?: string | undefined;
}

/**
 * Persistent SQLite store for `bug_sessions` and `feishu_bindings`, extending
 * {@link StorageClient} with single-bug transactional re-entry guards.
 */
export class BugSessionStore extends StorageClient {
    constructor(config?: StorageConfig) {
        super(config);
        this.migrateLegacyBugSessionsTableIfNeeded();
        this.exec(SCHEMA_SQL);
        this.ensureBugSessionsColumns();
    }

    private ensureBugSessionsColumns(): void {
        const columns = this.db.prepare('PRAGMA table_info(bug_sessions)').all() as Array<{
            name?: unknown;
        }>;
        const hasInitialStopReason = columns.some((col) => col.name === 'initial_stop_reason');
        if (!hasInitialStopReason) {
            this.exec('ALTER TABLE bug_sessions ADD COLUMN initial_stop_reason TEXT;');
        }
    }

    private migrateLegacyBugSessionsTableIfNeeded(): void {
        const row = this.db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bug_sessions'")
            .get() as { sql?: unknown } | undefined;

        if (!row || typeof row.sql !== 'string' || row.sql.includes("'force_closed'")) {
            return;
        }

        // PRAGMA foreign_keys cannot be toggled inside a transaction; disable around the rebuild
        // so dropping bug_sessions does not trigger ON DELETE CASCADE on feishu_bindings.
        // Copying via a staging table avoids ALTER TABLE RENAME rewriting feishu_bindings FKs.
        if (this.config.foreignKeys) {
            this.exec('PRAGMA foreign_keys = OFF;');
        }

        try {
            this.transaction(() => {
                this.exec('DROP TABLE IF EXISTS bug_sessions_legacy;');
                this.exec('CREATE TABLE bug_sessions_legacy AS SELECT * FROM bug_sessions;');
                this.exec('DROP TABLE bug_sessions;');
                this.exec(BUG_SESSIONS_TABLE_SQL);
                this.exec(
                    `INSERT INTO bug_sessions (${BUG_SESSIONS_COLUMNS})
                     SELECT ${BUG_SESSIONS_COLUMNS} FROM bug_sessions_legacy;`,
                );
                this.exec('DROP TABLE bug_sessions_legacy;');
            });
        } finally {
            if (this.config.foreignKeys) {
                this.exec('PRAGMA foreign_keys = ON;');
            }
        }

        if (this.config.foreignKeys) {
            const violations = this.db.prepare('PRAGMA foreign_key_check').all();
            if (violations.length > 0) {
                throw new SessionError(
                    `Foreign key check failed after bug_sessions migration: ${JSON.stringify(violations)}`,
                    { kind: 'storage' },
                );
            }
        }
    }

    /**
     * Retrieves the stored session record for `bugId`, or `undefined` if absent.
     */
    getSession(bugId: BugId | number): BugSessionRecord | undefined {
        const validBugId = toBugId(bugId, 'bugId');
        return this.queryOne('bug_sessions', parseBugSessionRow, { bug_id: validBugId });
    }

    /**
     * Lists stored bug sessions ordered by most recently updated first.
     */
    listSessions(filter: { status?: BugSessionStatus | undefined } = {}): BugSessionRecord[] {
        return this.query('bug_sessions', parseBugSessionRow, {
            ...(filter.status !== undefined && { where: { status: filter.status } }),
            orderBy: { updated_at: 'DESC', bug_id: 'ASC' },
        });
    }

    /**
     * Lists all bug sessions currently in `'active'` state.
     */
    listActiveSessions(): BugSessionRecord[] {
        return this.listSessions({ status: 'active' });
    }

    /**
     * Atomically checks re-entry rules for `bugId` and transitions new, `'closed'`, `'failed'`,
     * or (when `allowForceReopen` is `true`) `'force_closed'` rows into `'analyzing'`.
     * Returns `{ claimed: false, session }` when the bug is already `'analyzing'`, `'active'`,
     * `'force'`, or `'force_closed'` (unless `allowForceReopen` is enabled).
     */
    claimForOpen(input: ClaimSessionInput): ClaimSessionResult {
        const validBugId = toBugId(input.bugId, 'bugId');
        const title = normalizeNonEmptyText(input.title, 'title');
        const branchName = normalizeNonEmptyText(input.branchName, 'branchName');
        const worktreePath = normalizeNonEmptyText(input.worktreePath, 'worktreePath');
        const now = input.now ?? new Date().toISOString();

        return this.transaction(() => {
            const existing = this.queryOne('bug_sessions', parseBugSessionRow, {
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
            }

            if (existing) {
                this.update(
                    'bug_sessions',
                    {
                        title,
                        status: 'analyzing',
                        trigger_source: input.triggerSource,
                        track_assigntome: input.trackAssigntome ? 1 : 0,
                        zentao_status: null,
                        assigned_to: null,
                        provider: input.provider,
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

                const updated = this.queryOne('bug_sessions', parseBugSessionRow, {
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

            this.insert('bug_sessions', {
                bug_id: validBugId,
                title,
                status: 'analyzing',
                trigger_source: input.triggerSource,
                track_assigntome: input.trackAssigntome ? 1 : 0,
                zentao_status: null,
                assigned_to: null,
                provider: input.provider,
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

            const created = this.queryOne('bug_sessions', parseBugSessionRow, {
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
     * Updates ZenTao metadata and materialized `BugLog` directory path on an existing session.
     */
    updateProvisionedDetails(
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

        const affected = this.update('bug_sessions', updates, { bug_id: validBugId });
        if (Number(affected) === 0) {
            throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
        }
        return this.requireSession(validBugId);
    }

    /**
     * Transitions a session to `'active'` or `'force'` after initial analysis completes and saves `agentSessionId`.
     */
    markActive(bugId: BugId | number, input: MarkSessionActiveInput): BugSessionRecord {
        const validBugId = toBugId(bugId, 'bugId');
        const agentSessionId = normalizeNonEmptyText(input.agentSessionId, 'agentSessionId');
        const targetStatus = input.status ?? 'active';
        const now = input.now ?? new Date().toISOString();

        const affected = this.update(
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
        return this.requireSession(validBugId);
    }

    /**
     * Atomically promotes an `'active'` session in-place to `'force'`, preserving worktree and conversation context.
     * Idempotent when already `'force'`; throws `SessionError.state` when `'analyzing'` or non-active.
     */
    promoteToForce(bugId: BugId | number, now?: string): PromoteToForceResult {
        const validBugId = toBugId(bugId, 'bugId');
        const timestamp = now ?? new Date().toISOString();

        const outcome = this.transaction(() => {
            const existing = this.queryOne('bug_sessions', parseBugSessionRow, {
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

            this.update(
                'bug_sessions',
                {
                    status: 'force',
                    updated_at: timestamp,
                },
                { bug_id: validBugId },
            );

            const updated = this.queryOne('bug_sessions', parseBugSessionRow, {
                bug_id: validBugId,
            });
            if (!updated) {
                return { kind: 'not_found' as const };
            }

            return {
                kind: 'promoted' as const,
                session: updated,
            };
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
     * Updates the stored `agentSessionId` and/or `summary` after a follow-up prompt turn.
     */
    updateTurnResult(bugId: BugId | number, input: UpdateTurnResultInput): BugSessionRecord {
        const validBugId = toBugId(bugId, 'bugId');
        const now = input.now ?? new Date().toISOString();
        const updates: Record<string, string | null> = { updated_at: now };

        if (input.agentSessionId !== undefined) {
            updates['agent_session_id'] = normalizeNonEmptyText(
                input.agentSessionId,
                'agentSessionId',
            );
        }
        if (input.summary !== undefined) {
            updates['summary'] = input.summary;
        }
        if (input.initialStopReason !== undefined) {
            updates['initial_stop_reason'] = input.initialStopReason;
        }

        const affected = this.update('bug_sessions', updates, { bug_id: validBugId });
        if (Number(affected) === 0) {
            throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
        }
        return this.requireSession(validBugId);
    }

    /**
     * Marks a session as `'failed'`, optionally clearing rolled-back workspace/branch paths.
     */
    markFailed(bugId: BugId | number, input: MarkSessionFailedInput): BugSessionRecord {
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

        const affected = this.update('bug_sessions', updates, { bug_id: validBugId });
        if (Number(affected) === 0) {
            throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
        }
        return this.requireSession(validBugId);
    }

    /**
     * Marks a session as `'closed'` or `'force_closed'` after teardown and clears active branch/worktree/log paths.
     */
    markClosed(bugId: BugId | number, input: MarkSessionClosedInput = {}): BugSessionRecord {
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

        const affected = this.update('bug_sessions', updates, { bug_id: validBugId });
        if (Number(affected) === 0) {
            throw SessionError.notFound(`Bug session ${validBugId} not found`, validBugId);
        }
        return this.requireSession(validBugId);
    }

    /**
     * Inserts or updates a Feishu message/thread binding pointing to an existing `bugId`.
     */
    bindFeishuMessage(input: CreateFeishuBindingInput, now?: string): FeishuBindingRecord {
        const validBugId = toBugId(input.bugId, 'bugId');
        const messageId = normalizeNonEmptyText(input.messageId, 'messageId');
        const chatId = normalizeNonEmptyText(input.chatId, 'chatId');
        const chatType = normalizeNonEmptyText(input.chatType, 'chatType');
        const timestamp = now ?? new Date().toISOString();

        const existingSession = this.getSession(validBugId);
        if (!existingSession) {
            throw SessionError.notFound(
                `Cannot bind Feishu message '${messageId}': bug session ${validBugId} does not exist`,
                validBugId,
            );
        }

        this.run(
            `INSERT INTO feishu_bindings (message_id, root_id, thread_id, chat_id, chat_type, bug_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(message_id) DO UPDATE SET
                 root_id = excluded.root_id,
                 thread_id = excluded.thread_id,
                 chat_id = excluded.chat_id,
                 chat_type = excluded.chat_type,
                 bug_id = excluded.bug_id`,
            [
                messageId,
                input.rootId ?? null,
                input.threadId ?? null,
                chatId,
                chatType,
                validBugId,
                timestamp,
            ],
        );

        const stored = this.findByFeishuMessageId(messageId);
        if (!stored) {
            throw SessionError.state(`Failed to read back Feishu binding '${messageId}'`, validBugId);
        }
        return stored;
    }

    /**
     * Looks up a Feishu binding by exact `messageId`.
     */
    findByFeishuMessageId(messageId: string): FeishuBindingRecord | undefined {
        const validMessageId = normalizeNonEmptyText(messageId, 'messageId');
        return this.queryOne('feishu_bindings', parseFeishuBindingRow, {
            message_id: validMessageId,
        });
    }

    /**
     * Resolves a Feishu binding by matching `messageId`, then `parentId` (direct quoted message),
     * then `rootId`, then `threadId`.
     */
    findFeishuBinding(query: FindFeishuBindingQuery): FeishuBindingRecord | undefined {
        if (query.messageId !== undefined && query.messageId.trim().length > 0) {
            const byMessage = this.findByFeishuMessageId(query.messageId);
            if (byMessage) {
                return byMessage;
            }
        }
        if (query.parentId !== undefined && query.parentId.trim().length > 0) {
            const byParent = this.findByFeishuMessageId(query.parentId);
            if (byParent) {
                return byParent;
            }
        }
        if (query.rootId !== undefined && query.rootId.trim().length > 0) {
            const byRoot = this.querySql(
                'SELECT * FROM feishu_bindings WHERE root_id = ? OR message_id = ? ORDER BY created_at DESC LIMIT 1',
                parseFeishuBindingRow,
                [query.rootId.trim(), query.rootId.trim()],
            );
            if (byRoot[0]) {
                return byRoot[0];
            }
        }
        if (query.threadId !== undefined && query.threadId.trim().length > 0) {
            const byThread = this.querySql(
                'SELECT * FROM feishu_bindings WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1',
                parseFeishuBindingRow,
                [query.threadId.trim()],
            );
            if (byThread[0]) {
                return byThread[0];
            }
        }
        return undefined;
    }

    /**
     * Lists all Feishu bindings associated with `bugId`.
     */
    listFeishuBindingsByBugId(bugId: BugId | number): FeishuBindingRecord[] {
        const validBugId = toBugId(bugId, 'bugId');
        return this.query('feishu_bindings', parseFeishuBindingRow, {
            where: { bug_id: validBugId },
            orderBy: { created_at: 'ASC' },
        });
    }

    /**
     * Persists the latest Feishu proactive target (`user_id`, `open_id`, or `chat_id`)
     * observed from private messages so background poller notifications have a fallback destination.
     */
    saveDefaultFeishuTarget(target: ReceiverTarget, now?: string): void {
        const targetType = parseReceiverTargetType(target.type, 'target.type');
        const targetId = normalizeNonEmptyText(target.id, 'target.id');
        const timestamp = now ?? new Date().toISOString();
        this.run(
            `INSERT INTO feishu_app_state (key, value, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
                 value = excluded.value,
                 updated_at = excluded.updated_at`,
            [DEFAULT_FEISHU_TARGET_KEY, JSON.stringify({ type: targetType, id: targetId }), timestamp],
        );
    }

    /**
     * Reads the persisted fallback Feishu proactive target, or `undefined` if none has been recorded.
     */
    getDefaultFeishuTarget(): ReceiverTarget | undefined {
        const row = this.db
            .prepare('SELECT value FROM feishu_app_state WHERE key = ?')
            .get(DEFAULT_FEISHU_TARGET_KEY) as { value?: unknown } | undefined;
        if (!row || typeof row.value !== 'string') {
            return undefined;
        }
        try {
            const parsed = asRecord(JSON.parse(row.value) as unknown, 'default_feishu_target');
            const type = parseReceiverTargetType(parsed['type'], 'default_feishu_target.type');
            const id = normalizeNonEmptyText(parsed['id'], 'default_feishu_target.id');
            return { type, id };
        } catch {
            return undefined;
        }
    }

    private requireSession(bugId: BugId): BugSessionRecord {
        const record = this.getSession(bugId);
        if (!record) {
            throw SessionError.notFound(`Bug session ${bugId} not found`, bugId);
        }
        return record;
    }
}
