import { type StorageMigration } from '@bugrca/shared';

export const GATEWAY_SCHEMA_SQL = `
DROP INDEX IF EXISTS idx_registration_requests_pending_open_id;
DROP TABLE IF EXISTS registration_requests;
DROP TABLE IF EXISTS feishu_visitors;

CREATE TABLE IF NOT EXISTS gateway_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    feishu_open_id TEXT UNIQUE,
    feishu_user_id TEXT,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'disabled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS claim_tokens (
    token TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    max_uses INTEGER NOT NULL DEFAULT 2 CHECK (max_uses > 0),
    used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
    claimed_by_open_id TEXT,
    created_by TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_claim_tokens_email ON claim_tokens (email);

CREATE TABLE IF NOT EXISTS group_bindings (
    chat_id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    owner_open_id TEXT NOT NULL,
    owner_user_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unbound')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_bindings_email_status
    ON group_bindings (email, status);

CREATE TABLE IF NOT EXISTS group_members (
    chat_id TEXT NOT NULL,
    open_id TEXT NOT NULL,
    user_id TEXT,
    display_name TEXT,
    role TEXT NOT NULL CHECK (role IN ('owner', 'collaborator')),
    added_by_open_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (chat_id, open_id)
);

CREATE INDEX IF NOT EXISTS idx_group_members_open_id ON group_members (open_id);

CREATE TABLE IF NOT EXISTS outbound_messages (
    message_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    root_id TEXT,
    thread_id TEXT,
    email TEXT NOT NULL,
    client_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('gateway', 'client')),
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbound_messages_chat_id ON outbound_messages (chat_id);
CREATE INDEX IF NOT EXISTS idx_outbound_messages_root_id ON outbound_messages (root_id);
CREATE INDEX IF NOT EXISTS idx_outbound_messages_thread_id ON outbound_messages (thread_id);
`;

/**
 * Ordered `PRAGMA user_version` schema migrations for {@link GatewayStore}.
 */
export const GATEWAY_MIGRATIONS: readonly StorageMigration[] = [
    {
        version: 1,
        name: 'initial-gateway-schema',
        up(store) {
            store.exec(GATEWAY_SCHEMA_SQL);
        },
    },
];
