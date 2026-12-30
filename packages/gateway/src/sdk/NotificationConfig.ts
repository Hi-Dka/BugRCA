import { Domain, AppType, LoggerLevel } from '@larksuiteoapi/node-sdk';

/**
 * Defines configuration credentials, SDK settings, and optional default recipients for Feishu notifications.
 */
export interface NotificationConfig {
    /** Feishu application ID */
    appId: string;
    /** Feishu application secret */
    appSecret: string;
    /** Feishu (China) or Lark (International) domain */
    domain?: Domain | string | undefined;
    /** Feishu app type: SelfBuild (default) or ISV */
    appType?: AppType | undefined;
    /** Log level for Lark internal client */
    loggerLevel?: LoggerLevel | undefined;
    /** Optional default Feishu user ID (`user_id`) for proactive direct messages */
    defaultUserId?: string | undefined;
    /** Optional default Feishu open ID (`open_id`) for proactive direct messages */
    defaultOpenId?: string | undefined;
    /** Optional default chat ID (`chat_id`) to send notifications to */
    defaultChatId?: string | undefined;
}
