import { type StorageClient, type StorageMigration } from '@bugrca/shared';
import { asRecord, parseString } from '@bugrca/shared';

export const BUG_SESSIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS bug_sessions (
    bug_id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('analyzing', 'active', 'force', 'closed', 'force_closed', 'failed')),
    trigger_source TEXT NOT NULL CHECK (trigger_source IN ('poller', 'feishu', 'manual')),
    track_assigntome INTEGER NOT NULL CHECK (track_assigntome IN (0, 1)),
    zentao_status TEXT,
    assigned_to TEXT,
    provider TEXT NOT NULL,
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

export const SESSION_SCHEMA_SQL = `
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

const ALL_BUG_SESSIONS_COLUMNS = [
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
    'initial_stop_reason',
    'error_message',
    'created_at',
    'updated_at',
    'closed_at',
] as const;

/**
 * Adds any missing incremental columns to an existing `bug_sessions` table in place.
 * Currently ensures the `initial_stop_reason` column exists via `ALTER TABLE`.
 *
 * @param store - SQLite storage client bound to the session database.
 */
export function ensureBugSessionsColumns(store: StorageClient): void {
    const columns = store.querySql(
        'PRAGMA table_info(bug_sessions)',
        (raw, p) => asRecord(raw, p)['name'],
    );
    const hasInitialStopReason = columns.some((name) => name === 'initial_stop_reason');
    if (!hasInitialStopReason) {
        store.exec('ALTER TABLE bug_sessions ADD COLUMN initial_stop_reason TEXT;');
    }
}

/**
 * Rebuilds a pre-versioned `bug_sessions` table in place when its schema lacks the `'force_closed'` status or still has a restrictive `provider` check constraint.
 * Must be executed inside an active migration transaction with foreign keys disabled.
 *
 * @param store - SQLite storage client bound to the session database.
 */
function rebuildLegacyBugSessionsTableIfNeeded(store: StorageClient): void {
    const rows = store.querySql(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bug_sessions'",
        (raw, p) => {
            const val = asRecord(raw, p)['sql'];
            return val === undefined || val === null ? undefined : parseString(val, `${p}.sql`);
        },
    );
    const tableSql = rows[0];
    const needsStatusMigration =
        typeof tableSql === 'string' && !tableSql.includes("'force_closed'");
    const needsProviderMigration =
        typeof tableSql === 'string' && tableSql.includes('CHECK (provider IN');
    if (!needsStatusMigration && !needsProviderMigration) {
        return;
    }

    store.exec('DROP TABLE IF EXISTS bug_sessions_legacy;');
    store.exec('CREATE TABLE bug_sessions_legacy AS SELECT * FROM bug_sessions;');
    const legacyColumns = new Set(
        store.querySql('PRAGMA table_info(bug_sessions_legacy)', (raw, p) => {
            const name = asRecord(raw, p)['name'];
            return typeof name === 'string' ? name : '';
        }),
    );
    const copyColumns = ALL_BUG_SESSIONS_COLUMNS.filter((col) =>
        legacyColumns.has(col),
    ).join(', ');
    store.exec('DROP TABLE bug_sessions;');
    store.exec(BUG_SESSIONS_TABLE_SQL);
    store.exec(
        `INSERT INTO bug_sessions (${copyColumns})
         SELECT ${copyColumns} FROM bug_sessions_legacy;`,
    );
    store.exec('DROP TABLE bug_sessions_legacy;');
}

/**
 * Ordered `PRAGMA user_version` schema migrations for {@link BugSessionStore}.
 */
export const SESSION_MIGRATIONS: readonly StorageMigration[] = [
    {
        version: 1,
        name: 'initial-session-schema',
        disableForeignKeys: true,
        up(store) {
            rebuildLegacyBugSessionsTableIfNeeded(store);
            store.exec(SESSION_SCHEMA_SQL);
            ensureBugSessionsColumns(store);
        },
    },
];
