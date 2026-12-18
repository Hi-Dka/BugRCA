import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../utils/logger';
import { GatewayServer } from './GatewayServer';
import { loadGatewayConfig } from './config';

export * from './protocol';
export * from './config';
export * from './GatewayStore';
export * from './GatewayControl';
export * from './GatewayServer';

const log = logger.tag('GatewayMain');

function parseGatewayConfigPathArg(argv: readonly string[]): string | undefined {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--config' || arg === '-c') {
            const value = argv[i + 1];
            if (!value) {
                throw new Error(`Missing path value after ${arg}`);
            }
            return value;
        }
        if (arg?.startsWith('--config=')) {
            const value = arg.slice('--config='.length);
            if (!value) {
                throw new Error('Missing path value in --config=<path>');
            }
            return value;
        }
    }
    return undefined;
}

export async function startGatewayFromEnv(argv: readonly string[] = process.argv.slice(2)): Promise<GatewayServer> {
    const configPath = parseGatewayConfigPathArg(argv);
    const config = await loadGatewayConfig({ configPath });
    const server = new GatewayServer({ config });
    await server.start();
    return server;
}

async function main(): Promise<void> {
    const server = await startGatewayFromEnv();
    log.info(`Feishu proxy gateway ready on ${server.getWsUrl()}`);

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        log.info(`Received ${signal}, stopping gateway server...`);
        try {
            await server.stop();
        } finally {
            process.exit(0);
        }
    };

    process.once('SIGINT', () => {
        void shutdown('SIGINT');
    });
    process.once('SIGTERM', () => {
        void shutdown('SIGTERM');
    });
}

const isDirectExecution =
    process.argv[1] !== undefined &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
    main().catch((err) => {
        log.error(`Failed starting Feishu proxy gateway: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        process.exit(1);
    });
}
