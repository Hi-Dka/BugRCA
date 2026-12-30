import { isRecord, logger, NotificationError, type UploadImageResult } from '@bugrca/shared';
import { type LarkManager } from '../LarkManager';

const log = logger.tag('ImageApi');

/**
 * Provides Feishu IM image upload operations via `im.v1.image.create` (requires `im:resource` permission).
 */
export class ImageApi {
    /**
     * Creates an `ImageApi` backed by the provided `LarkManager`.
     *
     * @param larkManager - Manager supplying the configured Lark HTTP client.
     */
    constructor(private readonly larkManager: LarkManager) {}

    /**
     * Uploads an image buffer to Feishu and returns the resulting `imageKey` usable in Card 2.0 `img` elements.
     *
     * @param imageBuffer - Raw PNG/JPEG image bytes.
     * @param imageType - Feishu image purpose (`'message'` or `'avatar'`); defaults to `'message'`.
     * @returns A promise resolving to `{ imageKey }`.
     */
    async uploadImage(
        imageBuffer: Buffer,
        imageType: 'message' | 'avatar' = 'message',
    ): Promise<UploadImageResult> {
        if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
            throw new NotificationError('imageBuffer must be a non-empty Buffer');
        }

        const client = this.larkManager.getClient();
        try {
            const rawResp: unknown = await client.im.v1.image.create({
                data: {
                    image_type: imageType,
                    image: imageBuffer,
                },
            });

            let imageKey: string | undefined;
            if (isRecord(rawResp)) {
                if (typeof rawResp['image_key'] === 'string' && rawResp['image_key'].trim()) {
                    imageKey = rawResp['image_key'].trim();
                } else if (
                    isRecord(rawResp['data']) &&
                    typeof rawResp['data']['image_key'] === 'string' &&
                    rawResp['data']['image_key'].trim()
                ) {
                    imageKey = rawResp['data']['image_key'].trim();
                }
            }

            if (!imageKey) {
                throw new NotificationError(
                    'Feishu im.v1.image.create succeeded without returning an image_key (verify im:resource permission)',
                    undefined,
                    rawResp,
                );
            }

            log.info(`Uploaded image to Feishu (${imageBuffer.length} bytes, imageKey=${imageKey})`);
            return { imageKey };
        } catch (err) {
            if (err instanceof NotificationError) {
                throw err;
            }
            throw NotificationError.fromLarkError(err);
        }
    }
}
