import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '@bugrca/shared';
import { createBugRcaApp } from './app';
import { ConfigError, loadBugRcaConfig } from './config';

export * from './app';
export * from './agent';
export * from './config';
export * from './session';
export * from './bot';
export * from './zentao';
export * from './git';
export * from './archive';
export * from './workspace';

const log = logger.tag('index');

/**
 * Extracts an explicit configuration file path from CLI arguments (`--config <path>`, `-c <path>`, or `--config=<path>`).
 * Throws a `ConfigError` if a config flag is supplied without a valid path value.
 *
 * @param argv - Command-line arguments excluding the Node executable and script path.
 * @returns The specified config file path, or `undefined` if no config flag was passed.
 */
export function parseConfigPathArg(argv: readonly string[]): string | undefined {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg) {
            continue;
        }
        if (arg === '--config' || arg === '-c') {
            const value = argv[i + 1];
            if (!value || value.startsWith('-')) {
                throw new ConfigError(`${arg} requires a config file path`);
            }
            return value;
        }
        if (arg.startsWith('--config=')) {
            const value = arg.slice('--config='.length);
            if (!value) {
                throw new ConfigError('--config= requires a non-empty config file path');
            }
            return value;
        }
    }
    return undefined;
}

/**
 * Boots the BugRCA CLI process by loading configuration, creating and starting the app, and wiring `SIGINT`/`SIGTERM` graceful shutdown handlers.
 */
async function main(): Promise<void> {
    const configPath = parseConfigPathArg(process.argv.slice(2));
    const config = await loadBugRcaConfig({ configPath });
    log.info(`Loaded config from ${config.configPath}`);

    const app = createBugRcaApp(config);

    let shutdownPromise: Promise<void> | undefined;
    const shutdown = (signalName: string): void => {
        if (shutdownPromise) {
            return;
        }
        log.info(`Received ${signalName}, shutting down...`);
        shutdownPromise = app
            .stop()
            .then(() => {
                process.exit(0);
            })
            .catch((err: unknown) => {
                log.error(`Shutdown error: ${err instanceof Error ? err.message : String(err)}`);
                process.exit(1);
            });
    };

    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));

    try {
        await app.start();
    } catch (err) {
        log.error(`Startup failed: ${err instanceof Error ? err.message : String(err)}`);
        await app.stop().catch(() => undefined);
        process.exit(1);
    }
}

const isDirectExecution =
    process.argv[1] !== undefined &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
    void main();
}
