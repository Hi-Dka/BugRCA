import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk';
import { logger } from '@bugrca/shared';
import { AgentError } from '../errors/AgentError';
import { type ResolvedAgentConfig } from '../types/AgentConfig';

const log = logger.tag('AcpTransport');

const MAX_STDERR_CHARS = 4096;
const GRACEFUL_EXIT_TIMEOUT_MS = 2000;

/**
 * Holds a spawned ACP agent child process together with its NDJSON stdio transport stream.
 */
export interface SpawnedAcpProcess {
    child: ChildProcessWithoutNullStreams;
    stream: Stream;
}

/**
 * Spawns an ACP agent subprocess with piped stdio, captures rolling stderr output, and wires error and exit hooks to report terminal failures.
 * Throws an `AgentError` of kind `spawn` and invokes `callbacks.onTerminalError` if spawning fails synchronously.
 *
 * @param config - Resolved agent configuration supplying `command`, `args`, `cwd`, `env`, and `provider`.
 * @param callbacks - Lifecycle callbacks providing `isClosing` state and `onTerminalError` reporting.
 * @returns The spawned child process and its NDJSON `Stream`.
 */
export function spawnAcpProcess(
    config: ResolvedAgentConfig,
    callbacks: {
        isClosing: () => boolean;
        onTerminalError: (err: AgentError) => void;
    },
): SpawnedAcpProcess {
    log.debug(`Spawning ACP agent: ${config.command} ${config.args.join(' ')}`);

    let child: ChildProcessWithoutNullStreams;
    try {
        child = spawn(config.command, config.args, {
            cwd: config.cwd,
            env: config.env,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
    } catch (err) {
        const agentErr = AgentError.fromError(err, {
            kind: 'spawn',
            prefix: `Failed to spawn '${config.command}'`,
        });
        callbacks.onTerminalError(agentErr);
        throw agentErr;
    }

    let stderrBuffer = '';
    child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderrBuffer += text;
        if (stderrBuffer.length > MAX_STDERR_CHARS) {
            stderrBuffer = stderrBuffer.slice(stderrBuffer.length - MAX_STDERR_CHARS);
        }
        const trimmed = text.trim();
        if (trimmed.length > 0) {
            log.debug(`[${config.provider} stderr] ${trimmed}`);
        }
    });

    child.on('error', (err) => {
        if (!callbacks.isClosing()) {
            callbacks.onTerminalError(
                AgentError.fromError(err, {
                    kind: 'spawn',
                    prefix: `Failed to spawn '${config.command}'`,
                }),
            );
        }
    });

    child.on('exit', (code, signal) => {
        if (!callbacks.isClosing()) {
            callbacks.onTerminalError(
                AgentError.processExit(config.command, code, signal, stderrBuffer),
            );
        }
    });

    const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    return { child, stream };
}

/**
 * Terminates a running ACP child process by sending `SIGTERM` and escalating to `SIGKILL` after a grace period if it does not exit.
 * Returns immediately if `child` is undefined or has already exited.
 *
 * @param child - Optional child process handle to terminate.
 */
export async function terminateAcpProcess(
    child: ChildProcessWithoutNullStreams | undefined,
): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return;
    }

    await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(killTimer);
            child.removeListener('exit', finish);
            resolve();
        };

        const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
            finish();
        }, GRACEFUL_EXIT_TIMEOUT_MS);
        killTimer.unref?.();

        child.once('exit', finish);
        try {
            child.kill('SIGTERM');
        } catch {
            finish();
        }
    });
}
