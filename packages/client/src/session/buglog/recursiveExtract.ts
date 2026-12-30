import { access, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { logger } from '@bugrca/shared';
import {
    ArchiveError,
    detectArchiveFormat,
    extractArchive,
    stripArchiveExtension,
} from '../../archive';
import { formatErrorMessage, isCancellationError, isMediaFilename } from './attachments';

const log = logger.tag('bugLogExtract');

export const DEFAULT_MAX_ARCHIVE_DEPTH = 2;

/**
 * Options controlling recursive nested archive extraction inside a BugLog directory.
 */
export interface RecursiveExtractOptions {
    timeoutMs: number;
    maxDepth?: number;
    signal?: AbortSignal;
    warnings: string[];
}

/**
 * Result returned when a top-level archive and any nested archives inside it finish extracting.
 */
export interface RecursiveExtractResult {
    extractedDir: string;
    nestedExtractedCount: number;
}

/**
 * Checks whether a filesystem path already exists.
 *
 * @param targetPath - Path to test.
 * @returns `true` when the path exists; otherwise `false`.
 */
async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await access(targetPath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Allocates a collision-free path in `dir` by appending `-2`, `-3`, ... before the extension when needed.
 *
 * @param dir - Target directory path.
 * @param fileName - Desired basename (including extension).
 * @returns Unique absolute path inside `dir`.
 */
export async function allocateUniqueFilePath(dir: string, fileName: string): Promise<string> {
    const ext = path.extname(fileName);
    const stem = ext.length > 0 ? fileName.slice(0, -ext.length) : fileName;

    for (let suffix = 1; suffix <= 1000; suffix += 1) {
        const candidateName = suffix === 1 ? fileName : `${stem}-${suffix}${ext}`;
        const candidate = path.join(dir, candidateName);
        if (!(await pathExists(candidate))) {
            return candidate;
        }
    }

    throw new Error(`Failed to allocate unique file path for ${fileName} in ${dir}`);
}

/**
 * Allocates a collision-free directory name in `parentDir` by appending `-2`, `-3`, ... when needed.
 *
 * @param parentDir - Parent directory path.
 * @param baseName - Desired directory name.
 * @returns Unique absolute directory path inside `parentDir`.
 */
async function allocateUniqueDirPath(parentDir: string, baseName: string): Promise<string> {
    const safeBase = baseName.trim().length > 0 ? baseName.trim() : 'archive';
    for (let suffix = 1; suffix <= 1000; suffix += 1) {
        const candidateName = suffix === 1 ? safeBase : `${safeBase}-${suffix}`;
        const candidate = path.join(parentDir, candidateName);
        if (!(await pathExists(candidate))) {
            return candidate;
        }
    }
    throw new Error(`Failed to allocate unique extraction directory for ${safeBase} in ${parentDir}`);
}

/**
 * Recursively collects regular file paths under `rootDir` in sorted deterministic order.
 *
 * @param rootDir - Directory to walk.
 * @param signal - Optional abort signal.
 * @returns Array of absolute file paths found beneath `rootDir`.
 */
async function collectFilesRecursively(rootDir: string, signal?: AbortSignal): Promise<string[]> {
    const collected: string[] = [];

    const walk = async (dir: string): Promise<void> => {
        if (signal?.aborted) {
            throw ArchiveError.aborted('BugLog archive traversal aborted');
        }
        const entries = await readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else if (entry.isFile()) {
                collected.push(fullPath);
            }
        }
    };

    if (await pathExists(rootDir)) {
        await walk(rootDir);
    }
    return collected;
}

/**
 * Recursively extracts `archivePath` and any nested archives discovered inside its extracted output up to `maxDepth`.
 * Preserves the top-level archive in `log/` and removes successfully unpacked intermediate nested archive files.
 *
 * @param archivePath - Path of the top-level archive to extract.
 * @param extractedRootDir - Root `log/extracted/` directory for the current BugLog run.
 * @param options - Extraction timeout, max depth, abort signal, and mutable warnings array.
 * @returns Top-level extraction directory and count of nested archives unpacked, or `undefined` if top-level extraction failed.
 */
export async function extractArchiveRecursively(
    archivePath: string,
    extractedRootDir: string,
    options: RecursiveExtractOptions,
): Promise<RecursiveExtractResult | undefined> {
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_ARCHIVE_DEPTH;
    const topFormat = detectArchiveFormat(archivePath);
    if (!topFormat) {
        return undefined;
    }

    let nestedExtractedCount = 0;

    const extractNested = async (
        currentArchivePath: string,
        parentExtractDir: string,
        depth: number,
    ): Promise<void> => {
        if (options.signal?.aborted) {
            throw ArchiveError.aborted('BugLog archive extraction aborted');
        }
        const format = detectArchiveFormat(currentArchivePath);
        if (!format) {
            return;
        }
        if (depth > maxDepth) {
            const msg = `Skipped nested archive \`${path.basename(currentArchivePath)}\`: exceeded maximum nesting depth (${maxDepth})`;
            log.warn(msg);
            options.warnings.push(msg);
            return;
        }

        const baseName = stripArchiveExtension(path.basename(currentArchivePath));
        await mkdir(parentExtractDir, { recursive: true });
        const targetDir = await allocateUniqueDirPath(parentExtractDir, baseName);

        try {
            await extractArchive(currentArchivePath, targetDir, {
                format,
                timeoutMs: options.timeoutMs,
                ...(options.signal !== undefined && { signal: options.signal }),
            });
            nestedExtractedCount += 1;
        } catch (err) {
            if (isCancellationError(err, options.signal)) {
                throw err;
            }
            const errMsg = formatErrorMessage(err);
            log.warn(`Nested archive extraction failed for ${currentArchivePath}: ${errMsg}`);
            options.warnings.push(
                `Nested archive \`${path.basename(currentArchivePath)}\` extraction failed: ${errMsg}`,
            );
            return;
        }

        await rm(currentArchivePath, { force: true }).catch(() => undefined);

        const nestedFiles = await collectFilesRecursively(targetDir, options.signal);
        for (const nestedFile of nestedFiles) {
            if (detectArchiveFormat(nestedFile)) {
                await extractNested(nestedFile, path.dirname(nestedFile), depth + 1);
            }
        }
    };

    const topBaseName = stripArchiveExtension(path.basename(archivePath));
    await mkdir(extractedRootDir, { recursive: true });
    const topTargetDir = await allocateUniqueDirPath(extractedRootDir, topBaseName);

    await extractArchive(archivePath, topTargetDir, {
        format: topFormat,
        timeoutMs: options.timeoutMs,
        ...(options.signal !== undefined && { signal: options.signal }),
    });

    const firstLevelFiles = await collectFilesRecursively(topTargetDir, options.signal);
    for (const file of firstLevelFiles) {
        if (detectArchiveFormat(file)) {
            await extractNested(file, path.dirname(file), 2);
        }
    }

    return {
        extractedDir: topTargetDir,
        nestedExtractedCount,
    };
}

/**
 * Moves all image and video files discovered inside `extractedRootDir` into `mediaDir` using collision-safe filenames.
 *
 * @param extractedRootDir - Root `log/extracted/` directory to scan.
 * @param mediaDir - Destination `BugLog/<bugId>/<ts>/media/` directory.
 * @param signal - Optional abort signal.
 * @returns Array of final destination paths moved into `mediaDir`.
 */
export async function relocateExtractedMedia(
    extractedRootDir: string,
    mediaDir: string,
    signal?: AbortSignal,
): Promise<string[]> {
    const files = await collectFilesRecursively(extractedRootDir, signal);
    const movedPaths: string[] = [];

    for (const filePath of files) {
        if (!isMediaFilename(filePath)) {
            continue;
        }
        await mkdir(mediaDir, { recursive: true });
        const destPath = await allocateUniqueFilePath(mediaDir, path.basename(filePath));
        await rename(filePath, destPath);
        movedPaths.push(destPath);
        log.info(`Moved extracted media ${path.basename(filePath)} -> ${destPath}`);
    }

    return movedPaths;
}
