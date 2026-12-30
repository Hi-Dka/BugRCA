import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { ArchiveError } from './error';
import { extractArchive } from './extractor';
import {
    type ConsolidateLogcatOptions,
    type ConsolidatedLogcatSummary,
    type LogcatTimestampSummary,
} from './types';

const STAGING_DIR_PREFIX = '.unzip-staging-';
const TIMESTAMP_TOKEN_REGEX = /(\d{8}-\d{6})/;

function compareNatural(a: string, b: string): number {
    return a.localeCompare(b, 'en', { numeric: true });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw ArchiveError.aborted();
    }
}

async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await lstat(targetPath);
        return true;
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            return false;
        }
        throw err;
    }
}

async function moveFileAcrossDirs(srcPath: string, destPath: string): Promise<void> {
    try {
        await rename(srcPath, destPath);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno !== 'EXDEV') {
            throw err;
        }
        await copyFile(srcPath, destPath);
        await rm(srcPath, { force: true });
    }
}

async function moveFileWithCollisionSuffix(
    srcPath: string,
    destDir: string,
): Promise<{ destPath: string; renamed: boolean }> {
    const baseName = path.basename(srcPath);
    const parsed = path.parse(baseName);

    for (let attempt = 1; ; attempt++) {
        const candidateName =
            attempt === 1 ? baseName : `${parsed.name}-${attempt}${parsed.ext}`;
        const destPath = path.join(destDir, candidateName);
        if (!(await pathExists(destPath))) {
            await moveFileAcrossDirs(srcPath, destPath);
            return { destPath, renamed: attempt > 1 };
        }
    }
}

async function hasZipMagicBytes(filePath: string): Promise<boolean> {
    const handle = await open(filePath, 'r');
    try {
        const header = Buffer.alloc(4);
        const { bytesRead } = await handle.read(header, 0, 4, 0);
        if (bytesRead < 4) {
            return false;
        }
        return (
            header[0] === 0x50 &&
            header[1] === 0x4b &&
            ((header[2] === 0x03 && header[3] === 0x04) ||
                (header[2] === 0x05 && header[3] === 0x06))
        );
    } finally {
        await handle.close();
    }
}

/**
 * Recursively locates every subdirectory named `logcat` (case-insensitive) beneath `rootDir`.
 * Stops descending into a matched `logcat` directory so consolidated `tmp/` folders are skipped.
 */
export async function findLogcatDirectories(rootDirInput: string): Promise<string[]> {
    const rootDir = path.resolve(rootDirInput);
    const matched: string[] = [];

    async function walk(currentDir: string): Promise<void> {
        const entries = await readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) {
                continue;
            }
            const fullPath = path.join(currentDir, entry.name);
            if (entry.name.toLowerCase() === 'logcat') {
                matched.push(fullPath);
            } else {
                await walk(fullPath);
            }
        }
    }

    await walk(rootDir);
    matched.sort(compareNatural);
    return matched;
}

async function collectSortedRegularFiles(
    baseDir: string,
    skipNames: ReadonlySet<string>,
): Promise<Array<{ fullPath: string; relPath: string }>> {
    const collected: Array<{ fullPath: string; relPath: string }> = [];

    async function walk(currentDir: string, relPrefix: string): Promise<void> {
        const entries = await readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                continue;
            }
            if (skipNames.has(entry.name) || entry.name.startsWith(STAGING_DIR_PREFIX)) {
                continue;
            }
            const fullPath = path.join(currentDir, entry.name);
            const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                await walk(fullPath, relPath);
            } else if (entry.isFile()) {
                collected.push({ fullPath, relPath });
            }
        }
    }

    await walk(baseDir, '');
    collected.sort((a, b) => compareNatural(a.relPath, b.relPath));
    return collected;
}

async function pruneEmptySubdirs(logcatDir: string, tmpDirName: string): Promise<void> {
    async function walk(currentDir: string, isRoot: boolean): Promise<void> {
        const entries = await readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) {
                continue;
            }
            if (isRoot && entry.name === tmpDirName) {
                continue;
            }
            const subPath = path.join(currentDir, entry.name);
            await walk(subPath, false);
            const remaining = await readdir(subPath);
            if (remaining.length === 0) {
                await rmdir(subPath);
            }
        }
    }

    await walk(logcatDir, true);
}

async function summarizeTmpTimestamps(tmpDir: string): Promise<LogcatTimestampSummary> {
    const entries = await readdir(tmpDir, { withFileTypes: true });
    let wallClockStart: string | undefined;
    let wallClockEnd: string | undefined;
    let unsyncedFileCount = 0;

    for (const entry of entries) {
        if (!entry.isFile()) {
            continue;
        }
        const match = TIMESTAMP_TOKEN_REGEX.exec(entry.name);
        const token = match?.[1];
        if (!token) {
            continue;
        }
        const year = Number(token.slice(0, 4));
        if (year < 2000) {
            unsyncedFileCount += 1;
            continue;
        }
        if (wallClockStart === undefined || token < wallClockStart) {
            wallClockStart = token;
        }
        if (wallClockEnd === undefined || token > wallClockEnd) {
            wallClockEnd = token;
        }
    }

    const summary: LogcatTimestampSummary = { unsyncedFileCount };
    if (wallClockStart !== undefined) {
        summary.wallClockStart = wallClockStart;
    }
    if (wallClockEnd !== undefined) {
        summary.wallClockEnd = wallClockEnd;
    }
    return summary;
}

/**
 * Consolidates all `.zip` chunks (by extension or ZIP header magic bytes) and loose `.log`
 * files beneath a discovered `logcat` directory into `<logcatDir>/tmp/`, preserving filename
 * collisions with `-2`, `-3`, `-4`, ... suffixes before the extension and removing processed
 * intermediate chunks.
 */
export async function consolidateSingleLogcatDirectory(
    logcatDirInput: string,
    options: ConsolidateLogcatOptions = {},
): Promise<ConsolidatedLogcatSummary> {
    const logcatDir = path.resolve(logcatDirInput);
    const tmpDir = path.join(logcatDir, 'tmp');
    await mkdir(tmpDir, { recursive: true });

    const sources = await collectSortedRegularFiles(logcatDir, new Set(['tmp']));
    let fileCount = 0;
    let renamedCollisions = 0;
    let unpackedZipCount = 0;

    for (const source of sources) {
        throwIfAborted(options.signal);

        const isZip =
            source.fullPath.toLowerCase().endsWith('.zip') ||
            (await hasZipMagicBytes(source.fullPath));

        if (isZip) {
            const stagingDir = path.join(logcatDir, `${STAGING_DIR_PREFIX}${randomUUID()}`);
            try {
                await extractArchive(source.fullPath, stagingDir, {
                    format: 'zip',
                    timeoutMs: options.timeoutMs,
                    signal: options.signal,
                    ...(options.unzipCommand !== undefined && {
                        commands: { unzip: options.unzipCommand },
                    }),
                });
                const extractedFiles = await collectSortedRegularFiles(stagingDir, new Set());
                for (const file of extractedFiles) {
                    throwIfAborted(options.signal);
                    const moved = await moveFileWithCollisionSuffix(file.fullPath, tmpDir);
                    fileCount += 1;
                    if (moved.renamed) {
                        renamedCollisions += 1;
                    }
                }
                unpackedZipCount += 1;
            } finally {
                await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
            }
            await rm(source.fullPath, { force: true });
        } else if (source.fullPath.toLowerCase().endsWith('.log')) {
            const moved = await moveFileWithCollisionSuffix(source.fullPath, tmpDir);
            fileCount += 1;
            if (moved.renamed) {
                renamedCollisions += 1;
            }
        }
    }

    await pruneEmptySubdirs(logcatDir, 'tmp');
    const timestamps = await summarizeTmpTimestamps(tmpDir);

    return {
        logcatDir,
        tmpDir,
        fileCount,
        renamedCollisions,
        unpackedZipCount,
        timestamps,
    };
}

/**
 * Recursively discovers all `logcat` subdirectories inside `extractedRootDir` and consolidates
 * each one into its own `<logcatDir>/tmp/` directory.
 */
export async function consolidateLogcatDirectories(
    extractedRootDir: string,
    options: ConsolidateLogcatOptions = {},
): Promise<ConsolidatedLogcatSummary[]> {
    throwIfAborted(options.signal);
    const logcatDirs = await findLogcatDirectories(extractedRootDir);
    const summaries: ConsolidatedLogcatSummary[] = [];

    for (const logcatDir of logcatDirs) {
        throwIfAborted(options.signal);
        summaries.push(await consolidateSingleLogcatDirectory(logcatDir, options));
    }

    return summaries;
}
