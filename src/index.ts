import { createBugRcaApp } from './app';
import { ConfigError, loadBugRcaConfig } from './config';
import { logger } from './utils';

const log = logger.tag('index');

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

void main();
