import { type PermissionDecision } from '../../agent';
import {
    type CardActionHandler,
    type CardBuilder,
    type FeishuCardPayload,
    type ReceiverTarget,
    type ReplyOptions,
    type SendCardOptions,
    type SendMessageResult,
} from '@bugrca/shared';
import { type BugId } from '../../zentao';
import {
    type BugSessionRecord,
    type CreateFeishuBindingInput,
    type FeishuBindingRecord,
} from '../../session';

export const PERMISSION_ACTION_KIND = 'bugrca_permission';

export type InteractiveApprovalDecision = 'allow_once' | 'allow_always' | 'reject_once';
export type ResolutionReason =
    | InteractiveApprovalDecision
    | 'timeout'
    | 'turn_timeout'
    | 'aborted';

/**
 * Minimal Feishu notification client contract consumed by {@link FeishuPermissionCoordinator} for sending, replying, patching, and handling permission cards.
 */
export interface FeishuPermissionNotificationAdapter {
    replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult>;
    sendCard(
        target: ReceiverTarget | undefined,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: SendCardOptions,
    ): Promise<SendMessageResult>;
    patchCard?: (
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
    ) => Promise<void>;
    createCard(): CardBuilder;
    onCardAction(handler: CardActionHandler): () => void;
}

/**
 * Minimal session store contract consumed by {@link FeishuPermissionCoordinator} to look up bug titles, bindings, and default Feishu targets.
 */
export interface FeishuPermissionStore {
    getSession?(bugId: BugId | number): BugSessionRecord | undefined;
    listFeishuBindingsByBugId(bugId: BugId | number): FeishuBindingRecord[];
    bindFeishuMessage?:
        | ((input: CreateFeishuBindingInput, now?: string) => FeishuBindingRecord)
        | undefined;
    getDefaultFeishuTarget?: (() => ReceiverTarget | undefined) | undefined;
}

/**
 * Configuration options for {@link FeishuPermissionCoordinator}, including notification adapter, timeout, fallback decision, and access allowlists.
 */
export interface FeishuPermissionCoordinatorConfig {
    notification: FeishuPermissionNotificationAdapter;
    store?: FeishuPermissionStore | undefined;
    zentaoBaseUrl?: string | undefined;
    defaultUserId?: string | undefined;
    defaultOpenId?: string | undefined;
    defaultChatId?: string | undefined;
    allowedChatIds?: readonly string[] | undefined;
    allowedUserIds?: readonly string[] | undefined;
    allowedOpenIds?: readonly string[] | undefined;
    approvalTimeoutMs: number;
    fallbackDecision?: PermissionDecision | undefined;
}

/**
 * Immutable snapshot of permission request metadata captured when rendering pending and resolved Feishu approval cards.
 */
export interface CardRenderSnapshot {
    bugId: BugId;
    bugTitle?: string | undefined;
    toolKind: string;
    toolLabel?: string | undefined;
    inputPreview?: { lang: 'bash' | 'json'; content: string } | undefined;
    allowAlwaysOffered: boolean;
}

/**
 * Internal tracking entry for an in-flight permission approval request awaiting user action, timeout, or cancellation.
 */
export interface PendingApprovalEntry {
    requestId: string;
    snapshot: CardRenderSnapshot;
    sentMessageId: string;
    terminalPatchReason?: 'timeout' | 'turn_timeout' | 'aborted' | undefined;
    settle: (decision: PermissionDecision, reason: ResolutionReason) => void;
}

/**
 * Checks whether an `AbortSignal` reason represents a turn-level timeout object (`{ kind: 'timeout' }`).
 *
 * @param reason - Abort reason read from `AbortSignal.reason`.
 * @returns `true` if `reason` is a non-null object with `kind === 'timeout'`; otherwise `false`.
 */
export function isTurnTimeoutAbortReason(reason: unknown): boolean {
    return (
        typeof reason === 'object' &&
        reason !== null &&
        (reason as { kind?: unknown }).kind === 'timeout'
    );
}

/**
 * Type guard checking whether an unknown action value is a valid interactive permission approval decision (`'allow_once'`, `'allow_always'`, or `'reject_once'`).
 *
 * @param value - Unknown value parsed from a Feishu card action payload.
 * @returns `true` if `value` is an {@link InteractiveApprovalDecision}; otherwise `false`.
 */
export function isInteractiveDecision(value: unknown): value is InteractiveApprovalDecision {
    return value === 'allow_once' || value === 'allow_always' || value === 'reject_once';
}
