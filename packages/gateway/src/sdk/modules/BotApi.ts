import { logger } from '@bugrca/shared';
import { NotificationError, type FeishuBotInfo } from '@bugrca/shared';
import { type LarkManager } from '../LarkManager';

const log = logger.tag('BotApi');

/**
 * Represents the raw response payload returned by Feishu's `/open-apis/bot/v3/info` endpoint.
 */
interface BotInfoApiResponse {
    code?: number;
    msg?: string;
    bot?: {
        open_id?: string;
        app_name?: string;
    };
}

/**
 * Provides Feishu bot metadata lookup operations backed by `LarkManager`.
 */
export class BotApi {
    private cachedBotInfo: FeishuBotInfo | undefined;

    /**
     * Creates a `BotApi` instance using the given `LarkManager`.
     *
     * @param larkManager - Manager supplying the Feishu HTTP client.
     */
    constructor(private readonly larkManager: LarkManager) {}

    /**
     * Fetches and caches the Feishu bot's `openId` and optional `appName` from `/open-apis/bot/v3/info`.
     * Returns the cached result unless `options.forceRefresh` is `true`; throws `NotificationError` on non-zero API codes, missing `bot.open_id`, or transport failures.
     *
     * @param options - Optional settings; pass `forceRefresh: true` to bypass the in-memory cache.
     * @returns A promise resolving to the bot's `FeishuBotInfo`.
     */
    async resolveBotInfo(options?: { forceRefresh?: boolean | undefined }): Promise<FeishuBotInfo> {
        if (this.cachedBotInfo && options?.forceRefresh !== true) {
            return this.cachedBotInfo;
        }
        const client = this.larkManager.getClient();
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
                throw new NotificationError(
                    'Feishu /open-apis/bot/v3/info response missing bot.open_id',
                );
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
}
