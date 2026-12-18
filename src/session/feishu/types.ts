import {
    type CardActionHandler,
    type CardBuilder,
    type FeishuCardPayload,
    type MessageEvent,
    type MessageHandler,
    type ReceiverTarget,
    type ReplyOptions,
    type SendCardOptions,
    type SendMessageResult,
} from '../../notification';
import { type BugId, type ZenTaoBugDetailData, type ZenTaoBugListItem } from '../../zentao';
import { type FindFeishuBindingQuery } from '../store/BugSessionStore';
import {
    type ActiveOpenSessionResult,
    type BugSessionRecord,
    type BugSessionStatus,
    type CloseSessionResult,
    type CreateFeishuBindingInput,
    type FeishuBindingRecord,
    type OpenSessionOptions,
    type OpenSessionResult,
    type PromptSessionOptions,
    type PromptSessionResult,
} from '../types/SessionTypes';

/**
 * Minimal Feishu notification client contract consumed by {@link FeishuRouter}.
 */
export interface FeishuNotificationAdapter {
    onMessage(handler: MessageHandler): () => void;
    onCardAction?: ((handler: CardActionHandler) => () => void) | undefined;
    replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult>;
    patchCard?:
        | ((
              messageId: string,
              card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
          ) => Promise<void>)
        | undefined;
    sendCard?:
        | ((
              target: ReceiverTarget | undefined,
              card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
              options?: SendCardOptions,
          ) => Promise<SendMessageResult>)
        | undefined;
    createCard(): CardBuilder;
}

/**
 * Minimal session store contract consumed by {@link FeishuRouter}.
 */
export interface FeishuSessionStore {
    getSession(bugId: BugId | number): BugSessionRecord | undefined;
    listSessions?: ((filter?: { status?: BugSessionStatus }) => BugSessionRecord[]) | undefined;
    bindFeishuMessage?: ((input: CreateFeishuBindingInput, now?: string) => FeishuBindingRecord) | undefined;
    findFeishuBinding?: ((query: FindFeishuBindingQuery) => FeishuBindingRecord | undefined) | undefined;
    listFeishuBindingsByBugId?: ((bugId: BugId | number) => FeishuBindingRecord[]) | undefined;
    saveDefaultFeishuTarget?: ((target: ReceiverTarget, now?: string) => void) | undefined;
    getDefaultFeishuTarget?: (() => ReceiverTarget | undefined) | undefined;
}

/**
 * Minimal read-only ZenTao contract consumed by {@link FeishuRouter} for real-time status queries.
 */
export interface FeishuZenTaoReader {
    getAllBugs(options?: { signal?: AbortSignal | undefined }): Promise<ZenTaoBugListItem[]>;
    getBugDetail(
        bugId: BugId,
        options?: { signal?: AbortSignal | undefined },
    ): Promise<ZenTaoBugDetailData>;
}

/**
 * Minimal session manager contract consumed by {@link FeishuRouter}.
 */
export interface FeishuSessionManager {
    openSession(bugId: BugId | number, options?: OpenSessionOptions): Promise<OpenSessionResult>;
    forceOpenSession(
        bugId: BugId | number,
        options?: Omit<OpenSessionOptions, 'mode' | 'skipIfZenTaoTerminal'>,
    ): Promise<ActiveOpenSessionResult>;
    promptSession(
        bugId: BugId | number,
        prompt: string,
        options?: PromptSessionOptions,
    ): Promise<PromptSessionResult>;
    forceCloseSession(bugId: BugId | number): Promise<CloseSessionResult>;
}

export type FeishuBugListFilter = 'active' | 'failed' | 'closed' | 'all';

/**
 * Validation failure reason when parsing an inbound Feishu private message.
 */
export type InvalidFeishuCommandReason =
    | 'non_text'
    | 'empty'
    | 'missing_bug_id'
    | 'invalid_bug_id'
    | 'missing_action'
    | 'invalid_list_filter'
    | 'unknown_reply_command';

/**
 * Discriminated union produced by `parseFeishuCommand`.
 */
export type ParsedFeishuCommand =
    | {
          kind: 'ignored';
          reason: 'non_p2p';
      }
    | {
          kind: 'invalid';
          reason: InvalidFeishuCommandReason;
          bugId?: BugId;
          invalidFilter?: string;
      }
    | {
          kind: 'help';
          rawText: string;
      }
    | {
          kind: 'list';
          filter?: FeishuBugListFilter;
          rawText: string;
      }
    | {
          kind: 'bug_status';
          bugId: BugId;
          rawText: string;
      }
    | {
          kind: 'analysis';
          bugId: BugId;
          rawText: string;
      }
    | {
          kind: 'force';
          bugId: BugId;
          rawText: string;
      }
    | {
          kind: 'close';
          bugId: BugId;
          rawText: string;
      }
    | {
          kind: 'prompt';
          bugId: BugId;
          prompt: string;
          rawText: string;
      };

/**
 * Configuration for constructing {@link FeishuRouter}.
 */
export interface FeishuRouterConfig {
    notification: FeishuNotificationAdapter;
    sessionManager: FeishuSessionManager;
    store: FeishuSessionStore;
    zentao?: FeishuZenTaoReader | undefined;
    zentaoBaseUrl?: string | undefined;
    defaultUserId?: string | undefined;
    defaultOpenId?: string | undefined;
    defaultChatId?: string | undefined;
    allowedUserIds?: readonly string[] | undefined;
    allowedOpenIds?: readonly string[] | undefined;
    formatBugUrl?: ((bugId: BugId | number) => string) | undefined;
    maxCardMarkdownLength?: number | undefined;
    onBackgroundError?: ((error: unknown, event: MessageEvent) => void | Promise<void>) | undefined;
}
