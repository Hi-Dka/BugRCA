import * as lark from '@larksuiteoapi/node-sdk';
import { logger } from '../../utils/logger';
import { type NotificationConfig } from '../types/NotificationConfig';
import { NotificationError } from '../errors/NotificationError';

const log = logger.tag('LarkManager');

interface ResolvedNotificationConfig extends NotificationConfig {
    domain: lark.Domain | string;
    appType: lark.AppType;
}

export interface FeishuBotInfo {
    openId: string;
    appName?: string;
}

export interface FeishuEmailLookupEntry {
    email: string;
    openId?: string;
}

interface BotInfoApiResponse {
    code?: number;
    msg?: string;
    bot?: {
        open_id?: string;
        app_name?: string;
    };
}

/**
 * Translates friendly string aliases (`'feishu'` / `'lark'`) into SDK enum values
 * because `@larksuiteoapi/node-sdk` treats arbitrary strings as literal base URLs.
 */
export function normalizeLarkDomain(domain: lark.Domain | string | undefined): lark.Domain | string {
    if (domain === undefined) {
        return lark.Domain.Feishu;
    }
    if (typeof domain === 'string') {
        const trimmed = domain.trim();
        const lower = trimmed.toLowerCase();
        if (lower === '' || lower === 'feishu') {
            return lark.Domain.Feishu;
        }
        if (lower === 'lark') {
            return lark.Domain.Lark;
        }
        return trimmed.replace(/\/+$/, '');
    }
    return domain;
}

export class LarkManager {
    private readonly config: ResolvedNotificationConfig;
    private httpClient: lark.Client | undefined;
    private wsClient: lark.WSClient | undefined;
    private cachedBotInfo: FeishuBotInfo | undefined;

    constructor(config: NotificationConfig) {
        if (!config.appId || !config.appSecret) {
            throw new NotificationError('Feishu appId and appSecret must be provided');
        }
        this.config = {
            ...config,
            domain: normalizeLarkDomain(config.domain),
            appType: config.appType ?? lark.AppType.SelfBuild,
        };
        log.info(`LarkManager initialized for appId: ${config.appId}`);
    }

    getClient(): lark.Client {
        if (!this.httpClient) {
            const clientParams: ConstructorParameters<typeof lark.Client>[0] = {
                appId: this.config.appId,
                appSecret: this.config.appSecret,
                domain: this.config.domain,
                appType: this.config.appType,
            };

            if (this.config.loggerLevel !== undefined) {
                clientParams.loggerLevel = this.config.loggerLevel;
            }

            this.httpClient = new lark.Client(clientParams);
            log.debug('Feishu HTTP Client instantiated');
        }
        return this.httpClient;
    }

    getWSClient(): lark.WSClient {
        if (!this.wsClient) {
            const wsParams: ConstructorParameters<typeof lark.WSClient>[0] = {
                appId: this.config.appId,
                appSecret: this.config.appSecret,
                domain: this.config.domain,
                autoReconnect: true,
            };

            this.wsClient = new lark.WSClient(wsParams);
            log.debug('Feishu WSClient instantiated');
        }
        return this.wsClient;
    }

    getConfig(): NotificationConfig {
        return this.config;
    }

    getConnectionStatus(): lark.WSConnectionStatus {
        if (!this.wsClient) {
            return {
                state: 'idle',
                reconnectAttempts: 0,
            };
        }
        return this.wsClient.getConnectionStatus();
    }

    /**
     * Resolves and caches the bot's own `open_id` and `app_name` via `/open-apis/bot/v3/info`.
     */
    async resolveBotInfo(options?: { forceRefresh?: boolean | undefined }): Promise<FeishuBotInfo> {
        if (this.cachedBotInfo && options?.forceRefresh !== true) {
            return this.cachedBotInfo;
        }
        const client = this.getClient();
        try {
            const res = await client.request<BotInfoApiResponse>({
                url: '/open-apis/bot/v3/info',
                method: 'GET',
            });
            if (res.code !== 0 && res.code !== undefined) {
                throw new NotificationError(
                    res.msg || `Failed to resolve bot info (code ${res.code})`,
                    res.code,
                    res,
                );
            }
            const openId = res.bot?.open_id?.trim();
            if (!openId) {
                throw new NotificationError('Feishu /open-apis/bot/v3/info response missing bot.open_id');
            }
            const info: FeishuBotInfo = { openId };
            const appName = res.bot?.app_name?.trim();
            if (appName) {
                info.appName = appName;
            }
            this.cachedBotInfo = info;
            log.info(`Resolved Feishu bot open_id=${openId}`);
            return info;
        } catch (err) {
            throw NotificationError.fromLarkError(err);
        }
    }

    /**
     * Removes the bot itself from the specified group chat via `im.v1.chatMembers.delete`.
     */
    async leaveGroup(chatId: string): Promise<void> {
        const trimmed = chatId.trim();
        if (!trimmed) {
            throw new NotificationError('chatId must be provided to leaveGroup');
        }
        const client = this.getClient();
        try {
            const res = await client.im.v1.chatMembers.delete({
                path: { chat_id: trimmed },
                params: { member_id_type: 'app_id' },
                data: { id_list: [this.config.appId] },
            });
            if (res.code !== 0 && res.code !== undefined) {
                throw new NotificationError(
                    res.msg || `Failed leaving group ${trimmed} (code ${res.code})`,
                    res.code,
                    res,
                );
            }
            log.info(`Bot left unauthorized group ${trimmed}`);
        } catch (err) {
            throw NotificationError.fromLarkError(err);
        }
    }

    /**
     * Resolves internal Feishu user `open_id` values from emails via `contact.v3.user.batchGetId`.
     */
    async lookupUserIdsByEmails(emails: readonly string[]): Promise<FeishuEmailLookupEntry[]> {
        const normalized = emails.map((email) => email.trim()).filter((email) => email.length > 0);
        if (normalized.length === 0) {
            return [];
        }
        const client = this.getClient();
        try {
            const res = await client.contact.v3.user.batchGetId({
                params: { user_id_type: 'open_id' },
                data: { emails: normalized },
            });
            if (res.code !== 0 && res.code !== undefined) {
                throw new NotificationError(
                    res.msg || `Failed looking up user IDs by email (code ${res.code})`,
                    res.code,
                    res,
                );
            }
            const list = res.data?.user_list ?? [];
            return list
                .filter((entry): entry is { email: string; user_id?: string } => typeof entry.email === 'string')
                .map((entry) => {
                    const out: FeishuEmailLookupEntry = { email: entry.email };
                    const openId = entry.user_id?.trim();
                    if (openId) {
                        out.openId = openId;
                    }
                    return out;
                });
        } catch (err) {
            throw NotificationError.fromLarkError(err);
        }
    }

    async closeWSClient(): Promise<void> {
        if (this.wsClient) {
            log.info('Closing Feishu WebSocket connection');
            try {
                this.wsClient.close();
            } catch (err) {
                log.warn(`Error while closing WSClient: ${String(err)}`);
            }
            this.wsClient = undefined;
        }
    }
}
