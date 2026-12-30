import { NotificationError, type FeishuEmailLookupEntry } from '@bugrca/shared';
import { type LarkManager } from '../LarkManager';

/**
 * Provides Feishu contact directory lookup operations backed by `LarkManager`.
 */
export class ContactApi {
    /**
     * Creates a `ContactApi` instance using the given `LarkManager`.
     *
     * @param larkManager - Manager supplying the Feishu HTTP client.
     */
    constructor(private readonly larkManager: LarkManager) {}

    /**
     * Resolves Feishu user `open_id` values for the provided email addresses via `contact.v3.user.batchGetId`.
     * Trims and ignores blank emails, returning an empty array without making an API call if none remain; throws `NotificationError` on API or transport errors.
     *
     * @param emails - Collection of email addresses to look up.
     * @returns A promise resolving to an array of `FeishuEmailLookupEntry` records with optional `openId` values.
     */
    async lookupUserIdsByEmails(emails: readonly string[]): Promise<FeishuEmailLookupEntry[]> {
        const normalized = emails.map((email) => email.trim()).filter((email) => email.length > 0);
        if (normalized.length === 0) {
            return [];
        }
        const client = this.larkManager.getClient();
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
                .filter(
                    (entry): entry is { email: string; user_id?: string } =>
                        typeof entry.email === 'string',
                )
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
}
