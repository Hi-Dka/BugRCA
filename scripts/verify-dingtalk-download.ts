import path from 'node:path';
import { ZenTaoClient } from '@bugrca/client';

/**
 * Parses CLI flags (`--url`, `--password`, `--out`, `--qr`, `--state`, `--headed`) for manual DingTalk Drive download verification.
 *
 * @param argv - Command-line arguments excluding Node executable and script path.
 * @returns Parsed flag values.
 */
function parseArgs(argv: readonly string[]): {
    url: string;
    password?: string;
    outDir: string;
    qrPath: string;
    statePath: string;
    headless: boolean;
} {
    let url = '';
    let password: string | undefined;
    let outDir = './data/dingtalk-downloads';
    let qrPath = './data/dingtalk-qr.png';
    let statePath = './data/dingtalk-storage-state.json';
    let headless = true;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--url' && argv[i + 1]) {
            url = argv[++i]!;
        } else if (arg === '--password' && argv[i + 1]) {
            password = argv[++i]!;
        } else if (arg === '--out' && argv[i + 1]) {
            outDir = argv[++i]!;
        } else if (arg === '--qr' && argv[i + 1]) {
            qrPath = argv[++i]!;
        } else if (arg === '--state' && argv[i + 1]) {
            statePath = argv[++i]!;
        } else if (arg === '--headed') {
            headless = false;
        }
    }

    if (!url) {
        throw new Error(
            'Usage: npx tsx scripts/verify-dingtalk-download.ts --url <shareUrl> [--password <pwd>] [--out <dir>] [--qr <pngPath>] [--state <jsonPath>] [--headed]',
        );
    }

    const result: {
        url: string;
        password?: string;
        outDir: string;
        qrPath: string;
        statePath: string;
        headless: boolean;
    } = {
        url,
        outDir: path.resolve(outDir),
        qrPath: path.resolve(qrPath),
        statePath: path.resolve(statePath),
        headless,
    };
    if (password !== undefined) {
        result.password = password;
    }
    return result;
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    const client = new ZenTaoClient({ baseUrl: 'https://zentao.example.com' });

    const options: Parameters<ZenTaoClient['downloadDingTalkFile']>[0] = {
        url: args.url,
        destDir: args.outDir,
        qrCodeSavePath: args.qrPath,
        storageStatePath: args.statePath,
        headless: args.headless,
        onQrCode: (event) => {
            console.log(
                `[QR AUTH REQUIRED] Saved QR code PNG (${event.imageBuffer.length} bytes) to: ${event.savedPath ?? '(in-memory only)'}`,
            );
            console.log(`Scan the QR code with DingTalk to continue downloading...`);
        },
    };
    if (args.password !== undefined) {
        options.password = args.password;
    }

    const result = await client.downloadDingTalkFile(options);
    console.log('Download succeeded:', result);
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
});
