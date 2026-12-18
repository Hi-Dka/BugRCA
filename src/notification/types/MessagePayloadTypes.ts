export type MessageType = 'text' | 'interactive' | 'post';

export interface SendMessageResult {
    /** Feishu message ID assigned upon creation */
    messageId: string;
    /** Root message ID of the reply/thread chain when returned */
    rootId?: string;
    /** Parent message ID when returned by reply API */
    parentId?: string;
    /** Thread ID (`omt_*`) when returned */
    threadId?: string;
    /** Chat ID where message was delivered */
    chatId?: string;
    /** Creation timestamp in milliseconds */
    createTime?: string;
    /** Raw response from Feishu SDK */
    raw?: unknown;
}

export interface MessageSendOptions {
    /** Optional UUID for request idempotency */
    uuid?: string | undefined;
}

export type SendTextOptions = MessageSendOptions;
export type SendCardOptions = MessageSendOptions;
export type ReplyOptions = MessageSendOptions;
