import { nullable, parseSqliteBoolean } from '@bugrca/shared';
import { asRecord, parseEnum, parseId, parseNonEmptyString, parseString } from '@bugrca/shared';
import { toBugId } from '../../zentao';
import { SessionError } from '../errors/SessionError';
import { type BugSessionRecord, type FeishuBindingRecord } from '../types/SessionTypes';

const SESSION_STATUSES = [
    'analyzing',
    'active',
    'force',
    'closed',
    'force_closed',
    'failed',
] as const;
const TRIGGER_SOURCES = ['poller', 'feishu', 'manual'] as const;
const RECEIVER_TARGET_TYPES = ['chat_id', 'open_id', 'user_id', 'email', 'union_id'] as const;

const parseNullableString = nullable(parseString);
const parseStatus = parseEnum(SESSION_STATUSES);
const parseTriggerSource = parseEnum(TRIGGER_SOURCES);
const parseBugIdColumn = parseId(toBugId);

export const parseReceiverTargetType = parseEnum(RECEIVER_TARGET_TYPES);

/**
 * Validates that a value is a non-empty string and returns it trimmed.
 * Throws a validation `SessionError` if `value` is not a string or is blank after trimming.
 *
 * @param value - Unknown input value to validate.
 * @param fieldName - Field name included in the validation error message.
 * @returns The trimmed non-empty string.
 */
export function normalizeNonEmptyText(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw SessionError.validation(`${fieldName} must be a non-empty string`);
    }
    return value.trim();
}

/**
 * Parses and validates a raw SQLite row from the `bug_sessions` table into a `BugSessionRecord`.
 * Omits nullable optional properties when their column values are `null`.
 *
 * @param raw - Raw database row object returned by SQLite.
 * @param rowPath - Diagnostic path prefix used in field-level parse error messages.
 * @returns The typed `BugSessionRecord`.
 */
export function parseBugSessionRow(raw: unknown, rowPath: string): BugSessionRecord {
    const row = asRecord(raw, rowPath);

    const record: BugSessionRecord = {
        bugId: parseBugIdColumn(row['bug_id'], `${rowPath}.bug_id`),
        title: parseString(row['title'], `${rowPath}.title`),
        status: parseStatus(row['status'], `${rowPath}.status`),
        triggerSource: parseTriggerSource(row['trigger_source'], `${rowPath}.trigger_source`),
        trackAssigntome: parseSqliteBoolean(row['track_assigntome'], `${rowPath}.track_assigntome`),
        provider: parseNonEmptyString(row['provider'], `${rowPath}.provider`),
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

/**
 * Parses and validates a raw SQLite row from the `feishu_bindings` table into a `FeishuBindingRecord`.
 * Omits optional `rootId` and `threadId` properties when their column values are `null`.
 *
 * @param raw - Raw database row object returned by SQLite.
 * @param rowPath - Diagnostic path prefix used in field-level parse error messages.
 * @returns The typed `FeishuBindingRecord`.
 */
export function parseFeishuBindingRow(raw: unknown, rowPath: string): FeishuBindingRecord {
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
