import {
    type CardBuilder,
    type FeishuCardPayload,
    type MessageEvent,
    type MessageHandler,
    type ReplyOptions,
    type SendMessageResult,
} from '../../notification';
import { type BugId } from '../../zentao';
import {
    type ActiveOpenSessionResult,
    type BugSessionRecord,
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
    replyCard(
        messageId: string,
        card: CardBuilder | FeishuCardPayload | Record<string, unknown> | string,
        options?: ReplyOptions,
    ): Promise<SendMessageResult>;
    createCard(): CardBuilder;
}

/**
 * Minimal session store contract consumed by {@link FeishuRouter}.
 */
export interface FeishuSessionStore {
    getSession(bugId: BugId | number): BugSessionRecord | undefined;
    bindFeishuMessage?: ((input: CreateFeishuBindingInput, now?: string) => FeishuBindingRecord) | undefined;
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

/**
 * Validation failure reason when parsing an inbound Feishu private message.
 */
export type InvalidFeishuCommandReason =
    | 'non_text'
    | 'empty'
    | 'missing_bug_id'
    | 'invalid_bug_id'
    | 'missing_action';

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
    zentaoBaseUrl?: string | undefined;
    formatBugUrl?: ((bugId: BugId | number) => string) | undefined;
    maxCardMarkdownLength?: number | undefined;
    onBackgroundError?: ((error: unknown, event: MessageEvent) => void) | undefined;
}
