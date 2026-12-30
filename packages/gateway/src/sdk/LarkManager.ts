import * as lark from '@larksuiteoapi/node-sdk';
import { logger } from '@bugrca/shared';
import { NotificationError } from '@bugrca/shared';
import { type NotificationConfig } from './NotificationConfig';

const log = logger.tag('LarkManager');

/**
 * Represents a normalized notification configuration with resolved Feishu `domain` and `appType` values.
 */
interface ResolvedNotificationConfig extends NotificationConfig {
    domain: lark.Domain | string;
    appType: lark.AppType;
}

/**
 * Translates friendly string aliases (`'feishu'` / `'lark'`) into SDK enum values
 * because `@larksuiteoapi/node-sdk` treats arbitrary strings as literal base URLs.
 */
export function normalizeLarkDomain(
    domain: lark.Domain | string | undefined,
): lark.Domain | string {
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

/**
 * Manages the Feishu SDK configuration and lazily instantiated HTTP and WebSocket clients.
 */
export class LarkManager {
    private readonly config: ResolvedNotificationConfig;
    private httpClient: lark.Client | undefined;
    private wsClient: lark.WSClient | undefined;

    /**
     * Initializes the manager with validated Feishu credentials and normalized defaults.
     * Throws `NotificationError` when `appId` or `appSecret` is missing; defaults `domain` via `normalizeLarkDomain` and `appType` to `lark.AppType.SelfBuild`.
     *
     * @param config - Feishu notification configuration containing credentials and optional SDK settings.
     */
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

    /**
     * Returns the cached Feishu HTTP client, instantiating it on first access.
     *
     * @returns The lazily created `lark.Client` instance configured for this manager.
     */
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

    /**
     * Returns the cached Feishu WebSocket client, instantiating it with `autoReconnect` enabled on first access.
     *
     * @returns The lazily created `lark.WSClient` instance configured for this manager.
     */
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

    /**
     * Returns the resolved notification configuration held by this manager.
     *
     * @returns The `NotificationConfig` object with normalized `domain` and `appType`.
     */
    getConfig(): NotificationConfig {
        return this.config;
    }

    /**
     * Returns the current Feishu WebSocket connection status.
     * Falls back to an idle status with zero reconnect attempts if the WebSocket client has not been created yet.
     *
     * @returns The current `lark.WSConnectionStatus` reported by the WebSocket client or an idle default.
     */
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
     * Closes the active Feishu WebSocket client and clears the cached instance.
     * Logs a warning and still resets the client reference if closing throws an error.
     */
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
