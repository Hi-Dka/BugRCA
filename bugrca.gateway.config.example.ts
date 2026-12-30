import { defineGatewayConfig } from '@bugrca/gateway';

/**
 * BugRCA Feishu Proxy Gateway server configuration template (enterprise-internal edition).
 *
 * Copy this file to `bugrca.gateway.config.ts` on your gateway host, fill in your Feishu app
 * credentials and corporate super-admin emails, then start with `npm run gateway`.
 */
export default defineGatewayConfig({
    server: {
        host: '0.0.0.0',
        port: 8787,
        path: '/ws',
        /**
         * Public WebSocket URL included in proactive employee onboarding DM cards.
         */
        publicUrl: 'wss://gateway.example.com/ws',
        authTimeoutMs: 10_000,
        heartbeatTimeoutMs: 60_000,
        cardActionTimeoutMs: 2_500,
        claimTtlMs: 24 * 60 * 60 * 1000,
    },
    feishu: {
        appId: 'cli_your_feishu_app_id',
        appSecret: 'your_feishu_app_secret',
        domain: 'feishu',
        /**
         * Super-admin corporate emails automatically resolved via Feishu directory on startup.
         */
        adminEmails: ['admin@company.com'],
        /**
         * Optional fallback Feishu IDs for super admins.
         */
        adminOpenIds: [],
        adminUserIds: [],
        /**
         * Optional corporate email domain allowlist (e.g., ['company.com']).
         */
        allowedEmailDomains: ['company.com'],
        /**
         * Optional enterprise tenant_key override; when omitted, latched from verified admin events.
         */
        // allowedTenantKey: 'your_tenant_key',
    },
    storage: {
        dbPath: './data/gateway.sqlite',
    },
    /**
     * Optional bootstrap accounts seeded idempotently on first startup (plaintext never persisted).
     */
    seedUsers: [],
});
