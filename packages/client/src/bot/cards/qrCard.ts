import { type CardBuilder } from '@bugrca/shared';
import { type BugId } from '../../zentao';

/**
 * Input options for rendering a Feishu Card 2.0 DingTalk Drive QR authentication prompt.
 */
export interface DingTalkQrCardOptions {
    bugId: BugId;
    shareUrl: string;
    imageKey?: string;
    localQrPath?: string;
    uploadError?: string;
}

/**
 * Builds a Feishu Card 2.0 card prompting a user to scan a DingTalk Drive QR code to authorize log download.
 * Displays the uploaded QR image when `imageKey` is available, or falls back to local file instructions when image upload failed.
 *
 * @param card - Fresh `CardBuilder` instance to populate.
 * @param options - Bug ID, share link, and uploaded `imageKey` or local fallback path.
 * @returns The populated `CardBuilder`.
 */
export function buildDingTalkQrCard(
    card: CardBuilder,
    options: DingTalkQrCardOptions,
): CardBuilder {
    card.setTitle(`Bug #${options.bugId} · 钉钉网盘扫码验证`, 'orange')
        .setIcon('qr_outlined', 'orange')
        .addHeaderTag('待验证', 'orange')
        .setWidthMode('default');

    if (options.imageKey) {
        // Place the QR image in a balanced 2:3 column_set inside a standard-width card
        // so it renders at a comfortable scannable size without stretching full-screen.
        card.addRawElement({
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '16px',
            columns: [
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 2,
                    vertical_align: 'center',
                    elements: [
                        {
                            tag: 'img',
                            img_key: options.imageKey,
                            alt: {
                                tag: 'plain_text',
                                content: `Bug #${options.bugId} 钉钉扫码二维码`,
                            },
                            preview: true,
                        },
                    ],
                },
                {
                    tag: 'column',
                    width: 'weighted',
                    weight: 3,
                    vertical_align: 'center',
                    elements: [
                        {
                            tag: 'markdown',
                            content: `拉取 Bug **#${options.bugId}** 的钉钉网盘日志时触发了身份验证，请使用 **钉钉 App** 扫描左侧二维码完成授权。\n\n扫码后将自动保存登录态并继续下载（点击二维码可放大预览）。`,
                        },
                    ],
                },
            ],
        });
    } else {
        const localHint = options.localQrPath
            ? `\n- 本地二维码路径：\`${options.localQrPath}\``
            : '';
        const errHint = options.uploadError
            ? `\n- 上传失败原因：${options.uploadError}（请确认飞书应用已开通 \`im:resource\` 权限）`
            : '';
        card.addMarkdown(
            `拉取 Bug **#${options.bugId}** 的钉钉网盘日志时触发了身份验证，但未能将二维码图片上传到飞书。${localHint}${errHint}`,
        );
    }

    card.addNote(`分享链接：[打开钉钉网盘页面](${options.shareUrl})`);
    return card;
}

/**
 * Input options for rendering a resolved Feishu Card 2.0 DingTalk Drive QR authentication card after verification completes, fails, or is cancelled.
 */
export interface DingTalkQrResolvedCardOptions {
    bugId: BugId;
    shareUrl: string;
    status: 'verified' | 'failed' | 'aborted';
    filename?: string;
    errorMessage?: string;
}

/**
 * Builds a resolved Feishu Card 2.0 card replacing the pending DingTalk QR prompt once verification completes, fails, or is cancelled.
 *
 * @param card - Fresh `CardBuilder` instance to populate.
 * @param options - Bug ID, share link, terminal status, and optional filename or error message.
 * @returns The populated resolved `CardBuilder`.
 */
export function buildDingTalkQrResolvedCard(
    card: CardBuilder,
    options: DingTalkQrResolvedCardOptions,
): CardBuilder {
    const meta =
        options.status === 'verified'
            ? {
                  color: 'green' as const,
                  icon: 'done_outlined',
                  tagText: '已验证',
                  tagColor: 'green' as const,
                  body: options.filename
                      ? `✅ 已完成钉钉网盘扫码验证并保存登录态，日志 **${options.filename}** 已下载完成。`
                      : '✅ 已完成钉钉网盘扫码验证并保存登录态，正在继续处理日志。',
              }
            : options.status === 'aborted'
              ? {
                    color: 'grey' as const,
                    icon: 'warning_outlined',
                    tagText: '已取消',
                    tagColor: 'neutral' as const,
                    body: '⏹️ 钉钉网盘扫码验证已取消。',
                }
              : {
                    color: 'red' as const,
                    icon: 'warning_outlined',
                    tagText: '验证失败',
                    tagColor: 'red' as const,
                    body: options.errorMessage
                        ? `🚫 钉钉网盘验证或下载失败：${options.errorMessage}`
                        : '🚫 钉钉网盘验证或下载失败。',
                };

    return card
        .setTitle(`Bug #${options.bugId} · 钉钉网盘扫码验证`, meta.color)
        .setIcon(meta.icon, meta.color)
        .addHeaderTag(meta.tagText, meta.tagColor)
        .setWidthMode('default')
        .addMarkdown(meta.body)
        .addNote(`分享链接：[打开钉钉网盘页面](${options.shareUrl})`);
}
