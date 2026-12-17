import { type ExecFileException, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { ArchiveError } from './error';
import { type ArchiveFormat, type ExtractArchiveOptions, type ExtractArchiveResult } from './types';

const DEFAULT_ARCHIVE_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024;

const ARCHIVE_EXTENSION_PATTERNS: ReadonlyArray<{ suffix: string; format: ArchiveFormat }> = [
    { suffix: '.tar.zst', format: 'tar.zst' },
    { suffix: '.tar.gz', format: 'tar.gz' },
    { suffix: '.tgz', format: 'tar.gz' },
    { suffix: '.tar.bz2', format: 'tar.bz2' },
    { suffix: '.tbz2', format: 'tar.bz2' },
    { suffix: '.tar.xz', format: 'tar.xz' },
    { suffix: '.txz', format: 'tar.xz' },
    { suffix: '.tar', format: 'tar' },
    { suffix: '.zip', format: 'zip' },
    { suffix: '.zst', format: 'zst' },
];

/**
 * Detects a supported archive format from compound and single filename extensions.
 * Returns `undefined` for non-archive filenames such as `.mp4`, `.png`, or `.log`.
 */
export function detectArchiveFormat(filePath: string): ArchiveFormat | undefined {
    const lower = path.basename(filePath).toLowerCase();
    for (const entry of ARCHIVE_EXTENSION_PATTERNS) {
        if (lower.endsWith(entry.suffix)) {
            return entry.format;
        }
    }
    return undefined;
}

/**
 * Strips any recognized archive extension (including compound `.tar.*` suffixes) from a filename.
 */
export function stripArchiveExtension(fileName: string): string {
    const base = path.basename(fileName);
    const lower = base.toLowerCase();
    for (const entry of ARCHIVE_EXTENSION_PATTERNS) {
        if (lower.endsWith(entry.suffix)) {
            const stripped = base.slice(0, base.length - entry.suffix.length);
            return stripped.length > 0 ? stripped : base;
        }
    }
    const parsed = path.parse(base);
    return parsed.name || base;
}

function validateNonEmptyPath(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw ArchiveError.validation(`${fieldName} must be a non-empty string`);
    }
    return path.resolve(value);
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
    if (timeoutMs === undefined) {
        return DEFAULT_ARCHIVE_TIMEOUT_MS;
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw ArchiveError.validation('timeoutMs must be a positive finite number');
    }
    return timeoutMs;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw ArchiveError.aborted();
    }
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
    const rel = path.relative(rootPath, candidatePath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Validates archive entry paths listed prior to extraction so absolute paths, Windows drive paths,
 * NUL bytes, or `..` traversal segments are rejected before any extraction runs.
 */
export function validateArchiveEntryPaths(entries: readonly string[], archivePath: string): void {
    for (const rawEntry of entries) {
        const entry = rawEntry.replace(/\r$/, '');
        if (entry.length === 0) {
            continue;
        }
        if (entry.includes('\0')) {
            throw ArchiveError.unsafePath(
                `Archive '${archivePath}' contains NUL byte in entry path`,
            );
        }
        if (entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) {
            throw ArchiveError.unsafePath(
                `Archive '${archivePath}' contains absolute entry path: ${entry}`,
            );
        }
        const segments = entry.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
        let depth = 0;
        for (const seg of segments) {
            if (seg === '..') {
                depth -= 1;
                if (depth < 0) {
                    throw ArchiveError.unsafePath(
                        `Archive '${archivePath}' contains path traversal entry: ${entry}`,
                    );
                }
            } else {
                depth += 1;
            }
        }
    }
}

interface ExecResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

function runArchiveCommand(
    command: string,
    args: readonly string[],
    options: { cwd: string; timeoutMs: number; signal?: AbortSignal | undefined },
): Promise<ExecResult> {
    throwIfAborted(options.signal);

    return new Promise((resolve, reject) => {
        execFile(
            command,
            [...args],
            {
                cwd: options.cwd,
                timeout: options.timeoutMs,
                maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
                signal: options.signal,
                env: {
                    ...process.env,
                    LC_ALL: 'C',
                },
            },
            (error: ExecFileException | null, stdout: string, stderr: string) => {
                if (!error) {
                    resolve({ stdout, stderr, exitCode: 0 });
                    return;
                }

                if (
                    options.signal?.aborted ||
                    error.name === 'AbortError' ||
                    error.code === 'ABORT_ERR'
                ) {
                    reject(ArchiveError.aborted());
                    return;
                }

                if (error.killed && error.signal === 'SIGTERM') {
                    reject(ArchiveError.timeout(command, args, options.timeoutMs, stderr, error));
                    return;
                }

                if (typeof error.code === 'string') {
                    reject(ArchiveError.spawn(command, args, error));
                    return;
                }

                const exitCode = typeof error.code === 'number' ? error.code : undefined;
                reject(ArchiveError.commandFailed(command, args, exitCode, stderr, error));
            },
        );
    });
}

function buildTarArgs(
    format: Exclude<ArchiveFormat, 'zip' | 'zst'>,
    mode: 'list' | 'extract',
    archivePath: string,
    destDir?: string,
): string[] {
    const compressFlag =
        format === 'tar.zst'
            ? ['--zstd']
            : format === 'tar.gz'
              ? ['-z']
              : format === 'tar.bz2'
                ? ['-j']
                : format === 'tar.xz'
                  ? ['-J']
                  : [];

    if (mode === 'list') {
        return [...compressFlag, '-tf', archivePath];
    }
    return [...compressFlag, '-xf', archivePath, '-C', destDir!];
}

async function verifyStagedTreeSafety(stagingDir: string, archivePath: string): Promise<number> {
    const canonicalRoot = await realpath(stagingDir);
    let fileCount = 0;

    async function walk(currentDir: string, canonicalCurrentDir: string): Promise<void> {
        const entries = await readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            const info = await lstat(fullPath);

            if (info.isSymbolicLink()) {
                const rawTarget = await readlink(fullPath);
                const resolvedTarget = path.resolve(canonicalCurrentDir, rawTarget);
                if (!isWithinRoot(canonicalRoot, resolvedTarget)) {
                    throw ArchiveError.unsafePath(
                        `Archive '${archivePath}' contains symlink escaping extraction root: ${entry.name} -> ${rawTarget}`,
                    );
                }
                const realTarget = await realpath(fullPath).catch(() => undefined);
                if (realTarget !== undefined && !isWithinRoot(canonicalRoot, realTarget)) {
                    throw ArchiveError.unsafePath(
                        `Archive '${archivePath}' contains symlink resolving outside extraction root: ${entry.name} -> ${rawTarget}`,
                    );
                }
                continue;
            }

            if (info.isDirectory()) {
                const canonicalSub = await realpath(fullPath);
                if (!isWithinRoot(canonicalRoot, canonicalSub)) {
                    throw ArchiveError.unsafePath(
                        `Archive '${archivePath}' contains directory escaping extraction root: ${entry.name}`,
                    );
                }
                await walk(fullPath, canonicalSub);
            } else if (info.isFile()) {
                fileCount += 1;
            }
        }
    }

    await walk(stagingDir, canonicalRoot);
    return fileCount;
}

/**
 * Safely extracts a `.tar`, `.tar.zst`, `.tar.gz`/`.tgz`, `.tar.bz2`, `.tar.xz`, `.zip`,
 * or standalone `.zst` archive into `destDir`, validating entry paths and symlinks inside an
 * isolated staging directory before committing to `destDir`.
 */
export async function extractArchive(
    archivePathInput: string,
    destDirInput: string,
    options: ExtractArchiveOptions = {},
): Promise<ExtractArchiveResult> {
    const archivePath = validateNonEmptyPath(archivePathInput, 'archivePath');
    const destDir = validateNonEmptyPath(destDirInput, 'destDir');
    const timeoutMs = resolveTimeoutMs(options.timeoutMs);
    throwIfAborted(options.signal);

    const format = options.format ?? detectArchiveFormat(archivePath);
    if (!format) {
        throw ArchiveError.unsupportedFormat(archivePath);
    }

    const tarCmd = options.commands?.tar ?? 'tar';
    const unzipCmd = options.commands?.unzip ?? 'unzip';
    const zstdCmd = options.commands?.zstd ?? 'zstd';

    const parentDir = path.dirname(destDir);
    await mkdir(parentDir, { recursive: true });
    const stagingDir = path.join(parentDir, `.${path.basename(destDir)}.${randomUUID()}.staging`);
    await mkdir(stagingDir, { recursive: true });

    try {
        if (format === 'zst') {
            const base = path.basename(archivePath);
            const stripped = base.toLowerCase().endsWith('.zst')
                ? base.slice(0, -4)
                : `${base}.out`;
            const safeName = path.basename(stripped || 'output');
            validateArchiveEntryPaths([safeName], archivePath);
            const targetFile = path.join(stagingDir, safeName);
            await runArchiveCommand(zstdCmd, ['-d', '-f', archivePath, '-o', targetFile], {
                cwd: stagingDir,
                timeoutMs,
                signal: options.signal,
            });
        } else if (format === 'zip') {
            const listing = await runArchiveCommand(unzipCmd, ['-Z1', archivePath], {
                cwd: stagingDir,
                timeoutMs,
                signal: options.signal,
            }).catch((err: unknown) => {
                // Info-ZIP exits with 1 on empty zip archives; let extract stage verify or handle empty.
                if (
                    err instanceof ArchiveError &&
                    err.kind === 'command_failed' &&
                    err.exitCode === 1
                ) {
                    return { stdout: '', stderr: err.stderr ?? '', exitCode: 1 };
                }
                throw err;
            });

            const entryLines = listing.stdout.split('\n');
            validateArchiveEntryPaths(entryLines, archivePath);

            if (entryLines.some((line) => line.trim().length > 0)) {
                await runArchiveCommand(unzipCmd, ['-q', '-o', archivePath, '-d', stagingDir], {
                    cwd: stagingDir,
                    timeoutMs,
                    signal: options.signal,
                });
            }
        } else {
            const listArgs = buildTarArgs(format, 'list', archivePath);
            const listing = await runArchiveCommand(tarCmd, listArgs, {
                cwd: stagingDir,
                timeoutMs,
                signal: options.signal,
            });
            validateArchiveEntryPaths(listing.stdout.split('\n'), archivePath);

            const extractArgs = buildTarArgs(format, 'extract', archivePath, stagingDir);
            await runArchiveCommand(tarCmd, extractArgs, {
                cwd: stagingDir,
                timeoutMs,
                signal: options.signal,
            });
        }

        throwIfAborted(options.signal);
        const extractedFileCount = await verifyStagedTreeSafety(stagingDir, archivePath);

        // Commit atomically when destDir does not yet exist; otherwise replace safely.
        await rm(destDir, { recursive: true, force: true });
        await rename(stagingDir, destDir);

        return {
            archivePath,
            destDir,
            format,
            extractedFileCount,
        };
    } catch (error) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
    }
}
