import {
    type CardBuilder,
    type ReceiverTarget,
    type SendMessageResult,
    resolveDefaultReceiverTarget,
} from '@bugrca/shared';
import { logger } from '@bugrca/shared';
import { type PermissionApprovalContext } from '../../session';
import { buildResolvedPermissionCard } from './permissionCards';
import {
    type CardRenderSnapshot,
    type FeishuPermissionCoordinatorConfig,
} from './permissionTypes';

const log = logger.tag('FeishuPermission');

/**
 * Resolves the fallback Feishu receiver target for a permission card when replying to a specific message is unavailable or fails.
 * Checks `turnContext.replyTarget.chatId`, the latest stored Feishu binding for the bug, configured default targets, and the store's default Feishu target in order.
 *
 * @param config - Permission coordinator configuration with store and default target settings.
 * @param turnContext - Turn-scoped permission approval context.
 * @returns The resolved {@link ReceiverTarget}, or `undefined` when no destination is available.
 */
export function resolvePermissionFallbackTarget(
    config: FeishuPermissionCoordinatorConfig,
    turnContext: PermissionApprovalContext,
): ReceiverTarget | undefined {
    const directChatId = turnContext.replyTarget?.chatId?.trim();
    if (directChatId) {
        return { type: 'chat_id', id: directChatId };
    }

    const bindings = config.store?.listFeishuBindingsByBugId(turnContext.bugId) ?? [];
    const latestBinding = bindings[bindings.length - 1];
    if (latestBinding?.chatId) {
        return { type: 'chat_id', id: latestBinding.chatId };
    }

    const configuredTarget = resolveDefaultReceiverTarget(config);
    if (configuredTarget) {
        return configuredTarget;
    }

    return config.store?.getDefaultFeishuTarget?.();
}

/**
 * Persists a Feishu message-to-bug binding for a sent permission approval card when a store binding handler and chat ID are available.
 * Swallows and logs binding errors at debug level so card delivery is not disrupted.
 *
 * @param config - Permission coordinator configuration containing the optional session store.
 * @param turnContext - Turn-scoped permission approval context.
 * @param sent - Result returned after sending or replying with the permission card.
 * @param fallbackChatId - Optional chat ID used when `sent.chatId` is absent.
 * @param fallbackRootId - Optional root message ID used when `sent.rootId` is absent.
 */
function recordApprovalCardBinding(
    config: FeishuPermissionCoordinatorConfig,
    turnContext: PermissionApprovalContext,
    sent: SendMessageResult,
    fallbackChatId?: string,
    fallbackRootId?: string,
): void {
    const boundChatId = sent.chatId ?? fallbackChatId ?? turnContext.replyTarget?.chatId?.trim();
    if (!sent.messageId || !boundChatId || !config.store?.bindFeishuMessage) {
        return;
    }
    const rootId = sent.rootId ?? fallbackRootId;
    try {
        config.store.bindFeishuMessage({
            messageId: sent.messageId,
            ...(rootId !== undefined && { rootId }),
            ...(sent.threadId !== undefined && { threadId: sent.threadId }),
            chatId: boundChatId,
            chatType: 'group',
            bugId: turnContext.bugId,
        });
    } catch (bindErr) {
        log.debug(
            `Skipping Feishu binding update for permission card on bug ${turnContext.bugId}: ${String(bindErr)}`,
        );
    }
}

/**
 * Dispatches a permission approval card by replying to the originating Feishu message when possible, falling back to sending to the resolved chat target.
 *
 * @param config - Permission coordinator configuration containing notification adapter and store.
 * @param turnContext - Turn-scoped permission approval context.
 * @param card - Built pending permission approval {@link CardBuilder}.
 * @returns A promise resolving to the {@link SendMessageResult}, or `undefined` when no delivery target is available.
 */
export async function dispatchPermissionApprovalCard(
    config: FeishuPermissionCoordinatorConfig,
    turnContext: PermissionApprovalContext,
    card: CardBuilder,
): Promise<SendMessageResult | undefined> {
    const replyMessageId = turnContext.replyTarget?.messageId?.trim();
    if (replyMessageId) {
        try {
            const sent = await config.notification.replyCard(replyMessageId, card);
            recordApprovalCardBinding(
                config,
                turnContext,
                sent,
                turnContext.replyTarget?.chatId?.trim(),
                replyMessageId,
            );
            return sent;
        } catch (replyErr) {
            log.warn(
                `Failed replying permission card to message ${replyMessageId}, trying chat fallback: ${String(replyErr)}`,
            );
        }
    }

    const target = resolvePermissionFallbackTarget(config, turnContext);
    if (!target) {
        return undefined;
    }
    const sent = await config.notification.sendCard(target, card);
    recordApprovalCardBinding(
        config,
        turnContext,
        sent,
        target.type === 'chat_id' ? target.id : undefined,
    );
    return sent;
}

/**
 * Asynchronously patches a previously sent permission approval card to a terminal resolved state (`timeout`, `turn_timeout`, or `aborted`).
 * No-ops when `messageId` is blank or `config.notification.patchCard` is unavailable; logs patch failures as warnings.
 *
 * @param config - Permission coordinator configuration containing the notification adapter.
 * @param messageId - Feishu message ID of the pending permission card to update.
 * @param snapshot - Captured permission request metadata for re-rendering the card.
 * @param reason - Terminal reason why the approval ended without an interactive user decision.
 */
export function patchTerminalPermissionCard(
    config: FeishuPermissionCoordinatorConfig,
    messageId: string,
    snapshot: CardRenderSnapshot,
    reason: 'timeout' | 'turn_timeout' | 'aborted',
): void {
    if (!messageId.trim() || !config.notification.patchCard) {
        return;
    }
    const updatedCard = buildResolvedPermissionCard(
        () => config.notification.createCard(),
        snapshot,
        reason,
    );
    void config.notification.patchCard(messageId, updatedCard).catch((patchErr: unknown) => {
        log.warn(
            `Failed patching expired/aborted approval card ${messageId}: ${String(patchErr)}`,
        );
    });
}
