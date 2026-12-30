import { type ReceiverTarget } from '@bugrca/shared';
import { type StorageClient } from '@bugrca/shared';
import { asRecord } from '@bugrca/shared';
import { type BugId, toBugId } from '../../zentao';
import { SessionError } from '../errors/SessionError';
import {
    type CreateFeishuBindingInput,
    type FeishuBindingRecord,
} from '../types/SessionTypes';
import {
    normalizeNonEmptyText,
    parseBugSessionRow,
    parseFeishuBindingRow,
    parseReceiverTargetType,
} from './parsers';
import { type FindFeishuBindingQuery } from './types';

const DEFAULT_FEISHU_TARGET_KEY = 'default_feishu_target';

/**
 * Inserts or updates a Feishu message binding linked to an existing bug session.
 * Throws a `notFound` `SessionError` if the target `bug_sessions` row does not exist.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param input - Feishu message identifiers, chat metadata, and target `bugId`.
 * @param now - Optional ISO timestamp used for `created_at` on insert; defaults to the current time.
 * @returns The persisted `FeishuBindingRecord`.
 */
export function bindSessionFeishuMessage(
    store: StorageClient,
    input: CreateFeishuBindingInput,
    now?: string,
): FeishuBindingRecord {
    const validBugId = toBugId(input.bugId, 'bugId');
    const messageId = normalizeNonEmptyText(input.messageId, 'messageId');
    const chatId = normalizeNonEmptyText(input.chatId, 'chatId');
    const chatType = normalizeNonEmptyText(input.chatType, 'chatType');
    const timestamp = now ?? new Date().toISOString();

    const existingSession = store.queryOne('bug_sessions', parseBugSessionRow, {
        bug_id: validBugId,
    });
    if (!existingSession) {
        throw SessionError.notFound(
            `Cannot bind Feishu message '${messageId}': bug session ${validBugId} does not exist`,
            validBugId,
        );
    }

    store.run(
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

    const stored = findSessionByFeishuMessageId(store, messageId);
    if (!stored) {
        throw SessionError.state(`Failed to read back Feishu binding '${messageId}'`, validBugId);
    }
    return stored;
}

/**
 * Looks up a Feishu binding by its exact `message_id`.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param messageId - Non-empty Feishu message identifier to search for.
 * @returns The matching `FeishuBindingRecord`, or `undefined` if none exists.
 */
export function findSessionByFeishuMessageId(
    store: StorageClient,
    messageId: string,
): FeishuBindingRecord | undefined {
    const validMessageId = normalizeNonEmptyText(messageId, 'messageId');
    return store.queryOne('feishu_bindings', parseFeishuBindingRow, {
        message_id: validMessageId,
    });
}

/**
 * Resolves a Feishu binding by checking `messageId`, `parentId`, `rootId`, and `threadId` in priority order.
 * Returns the first match found, preferring the most recent row when matching by `rootId` or `threadId`.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param query - Lookup query containing one or more Feishu message or thread identifiers.
 * @returns The matched `FeishuBindingRecord`, or `undefined` when no identifier matches.
 */
export function findSessionFeishuBinding(
    store: StorageClient,
    query: FindFeishuBindingQuery,
): FeishuBindingRecord | undefined {
    if (query.messageId !== undefined && query.messageId.trim().length > 0) {
        const byMessage = findSessionByFeishuMessageId(store, query.messageId);
        if (byMessage) {
            return byMessage;
        }
    }
    if (query.parentId !== undefined && query.parentId.trim().length > 0) {
        const byParent = findSessionByFeishuMessageId(store, query.parentId);
        if (byParent) {
            return byParent;
        }
    }
    if (query.rootId !== undefined && query.rootId.trim().length > 0) {
        const byRoot = store.querySql(
            'SELECT * FROM feishu_bindings WHERE root_id = ? OR message_id = ? ORDER BY created_at DESC LIMIT 1',
            parseFeishuBindingRow,
            [query.rootId.trim(), query.rootId.trim()],
        );
        if (byRoot[0]) {
            return byRoot[0];
        }
    }
    if (query.threadId !== undefined && query.threadId.trim().length > 0) {
        const byThread = store.querySql(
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
 * Lists all Feishu bindings associated with a bug session ordered by creation time ascending.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param bugId - Bug identifier whose bindings should be listed.
 * @returns An array of `FeishuBindingRecord` entries for the bug.
 */
export function listSessionFeishuBindings(
    store: StorageClient,
    bugId: BugId | number,
): FeishuBindingRecord[] {
    const validBugId = toBugId(bugId, 'bugId');
    return store.query('feishu_bindings', parseFeishuBindingRow, {
        where: { bug_id: validBugId },
        orderBy: { created_at: 'ASC' },
    });
}

/**
 * Persists the default Feishu notification receiver target in the `feishu_app_state` table.
 *
 * @param store - SQLite storage client bound to the session database.
 * @param target - Validated Feishu receiver target (`type` and `id`) to store.
 * @param now - Optional ISO timestamp for `updated_at`; defaults to the current time.
 */
export function saveSessionDefaultFeishuTarget(
    store: StorageClient,
    target: ReceiverTarget,
    now?: string,
): void {
    const targetType = parseReceiverTargetType(target.type, 'target.type');
    const targetId = normalizeNonEmptyText(target.id, 'target.id');
    const timestamp = now ?? new Date().toISOString();
    store.run(
        `INSERT INTO feishu_app_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             updated_at = excluded.updated_at`,
        [DEFAULT_FEISHU_TARGET_KEY, JSON.stringify({ type: targetType, id: targetId }), timestamp],
    );
}

/**
 * Reads the persisted default Feishu notification receiver target from `feishu_app_state`.
 * Returns `undefined` when no value is stored or when the stored JSON payload is malformed.
 *
 * @param store - SQLite storage client bound to the session database.
 * @returns The stored `ReceiverTarget`, or `undefined` if absent or invalid.
 */
export function getSessionDefaultFeishuTarget(
    store: StorageClient,
): ReceiverTarget | undefined {
    const rows = store.querySql(
        'SELECT value FROM feishu_app_state WHERE key = ?',
        (raw, p) => asRecord(raw, p)['value'],
        [DEFAULT_FEISHU_TARGET_KEY],
    );
    const rawValue = rows[0];
    if (typeof rawValue !== 'string') {
        return undefined;
    }
    try {
        const parsed = asRecord(JSON.parse(rawValue) as unknown, 'default_feishu_target');
        const type = parseReceiverTargetType(parsed['type'], 'default_feishu_target.type');
        const id = normalizeNonEmptyText(parsed['id'], 'default_feishu_target.id');
        return { type, id };
    } catch {
        return undefined;
    }
}
