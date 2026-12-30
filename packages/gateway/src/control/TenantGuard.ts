import { logger } from '@bugrca/shared';
import { type GatewayFeishuAdapter } from './types';

const log = logger.tag('GatewayControl');

/**
 * Enforces enterprise-internal tenant isolation, lazily pinning the first verified
 * super-admin tenant key when not explicitly configured and auto-leaving unauthorized groups.
 */
export class TenantGuard {
    private readonly explicitTenantKey: string | undefined;
    private pinnedTenantKey: string | undefined;

    /**
     * Creates a `TenantGuard` with an optional explicitly configured enterprise tenant key.
     *
     * @param feishu - Minimal Feishu adapter providing optional `leaveGroup` capability for auto-leaving unauthorized groups.
     * @param allowedTenantKey - Optional explicit enterprise tenant key; when omitted, the first trusted super-admin tenant key is lazily pinned.
     */
    constructor(
        private readonly feishu: Pick<GatewayFeishuAdapter, 'leaveGroup'>,
        allowedTenantKey?: string,
    ) {
        const explicit = allowedTenantKey?.trim();
        this.explicitTenantKey = explicit && explicit.length > 0 ? explicit : undefined;
        this.pinnedTenantKey = this.explicitTenantKey;
    }

    /**
     * Returns the currently active enterprise tenant key, whether explicitly configured or lazily pinned.
     *
     * @returns The pinned tenant key, or `undefined` if no tenant key has been established yet.
     */
    getExpectedTenantKey(): string | undefined {
        return this.pinnedTenantKey;
    }

    /**
     * Checks whether a candidate tenant key is permitted under the current tenant pinning state.
     * Returns `true` when no tenant key is pinned yet or when `candidate` is empty/undefined.
     *
     * @param candidate - Optional tenant key from an incoming Feishu event or mention.
     * @returns `true` if allowed; `false` if a pinned tenant key exists and differs from `candidate`.
     */
    isTenantKeyAllowed(candidate: string | undefined): boolean {
        const trimmed = candidate?.trim();
        if (!trimmed || !this.pinnedTenantKey) {
            return true;
        }
        return trimmed === this.pinnedTenantKey;
    }

    /**
     * Lazily pins the enterprise tenant key from a trusted super-admin event when no explicit or previously pinned key exists.
     *
     * @param isTrusted - Whether the event originated from a verified super-admin.
     * @param candidate - Optional tenant key to pin if non-empty.
     */
    latchTenantKeyIfTrusted(isTrusted: boolean, candidate: string | undefined): void {
        if (!isTrusted || this.explicitTenantKey || this.pinnedTenantKey) {
            return;
        }
        const trimmed = candidate?.trim();
        if (trimmed) {
            this.pinnedTenantKey = trimmed;
            log.info(`Pinned enterprise tenant_key=${trimmed}`);
        }
    }

    /**
     * Logs a warning and attempts to remove the bot from an unauthorized group via `feishu.leaveGroup` if available.
     * Swallows and logs any error thrown by `leaveGroup`.
     *
     * @param chatId - Feishu group `chatId` to leave.
     * @param reason - Human-readable reason logged alongside the leave attempt.
     */
    async attemptAutoLeave(chatId: string, reason: string): Promise<void> {
        log.warn(`${reason}; leaving group ${chatId}`);
        if (this.feishu.leaveGroup) {
            try {
                await this.feishu.leaveGroup(chatId);
            } catch (err) {
                log.warn(`Failed leaving group ${chatId}: ${String(err)}`);
            }
        }
    }
}
