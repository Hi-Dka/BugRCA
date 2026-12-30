import { logger } from '@bugrca/shared';
import { NotificationError } from '@bugrca/shared';
import { type LarkManager } from '../LarkManager';

const log = logger.tag('ChatApi');

/**
 * Provides Feishu group chat management operations backed by `LarkManager`.
 */
export class ChatApi {
    /**
     * Creates a `ChatApi` instance using the given `LarkManager`.
     *
     * @param larkManager - Manager supplying the Feishu HTTP client and app configuration.
     */
    constructor(private readonly larkManager: LarkManager) {}

    /**
     * Removes the configured bot application from the specified Feishu group chat.
     * Trims `chatId` and throws `NotificationError` if it is empty or if the Feishu API returns a non-zero code or fails.
     *
     * @param chatId - Feishu group `chat_id` to leave.
     */
    async leaveGroup(chatId: string): Promise<void> {
        const trimmed = chatId.trim();
        if (!trimmed) {
            throw new NotificationError('chatId must be provided to leaveGroup');
        }
        const client = this.larkManager.getClient();
        const appId = this.larkManager.getConfig().appId;
        try {
            const res = await client.im.v1.chatMembers.delete({
                path: { chat_id: trimmed },
                params: { member_id_type: 'app_id' },
                data: { id_list: [appId] },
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
}
