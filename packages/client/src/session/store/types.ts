import { type AgentProvider } from '../../agent';
import { type BugId } from '../../zentao';
import { type BugSessionRecord, type SessionTriggerSource } from '../types/SessionTypes';

/**
 * Input payload for claiming a bug session slot before opening or reopening an analysis window.
 */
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

/**
 * Outcome returned when attempting to promote an existing bug session into `'force'` mode.
 */
export interface PromoteToForceResult {
    promoted: boolean;
    session: BugSessionRecord;
}

/**
 * Optional ZenTao metadata and BugLog directory updates persisted after worktree provisioning.
 */
export interface UpdateProvisionedDetailsInput {
    title?: string | undefined;
    zentaoStatus?: string | undefined;
    assignedTo?: string | undefined;
    bugLogDir?: string | undefined;
    now?: string | undefined;
}

/**
 * Input payload for transitioning a claimed bug session to `'active'` or `'force'` after the initial agent turn.
 */
export interface MarkSessionActiveInput {
    agentSessionId: string;
    status?: 'active' | 'force' | undefined;
    summary?: string | undefined;
    initialStopReason?: string | undefined;
    now?: string | undefined;
}

/**
 * Optional fields updated on a bug session after completing a follow-up or resume agent turn.
 */
export interface UpdateTurnResultInput {
    agentSessionId?: string | undefined;
    summary?: string | undefined;
    initialStopReason?: string | undefined;
    now?: string | undefined;
}

/**
 * Input payload for marking a bug session as `'failed'` with an error message and optional workspace path cleanup.
 */
export interface MarkSessionFailedInput {
    errorMessage: string;
    clearWorkspacePaths?: boolean | undefined;
    now?: string | undefined;
}

/**
 * Optional ZenTao state and close mode metadata recorded when marking a bug session as closed.
 */
export interface MarkSessionClosedInput {
    status?: 'closed' | 'force_closed' | undefined;
    zentaoStatus?: string | undefined;
    assignedTo?: string | undefined;
    now?: string | undefined;
}

/**
 * Lookup criteria used to resolve a Feishu message binding by message, parent, root, or thread identifier.
 */
export interface FindFeishuBindingQuery {
    messageId?: string | undefined;
    parentId?: string | undefined;
    rootId?: string | undefined;
    threadId?: string | undefined;
}
