import { lstat, mkdir, readdir, readlink, realpath, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { type BugId, toBugId } from '../../zentao';
import { type LinkBugLogResult } from './types';

const BUGLOG_ARCHIVE_DIR_NAME = 'archive';

/**
 * Moves `srcDir` to `destDir`, merging entries with `-merged-<n>` collision suffixes if `destDir` already exists.
 * Returns `false` when `srcDir` does not exist (`ENOENT`); removes `srcDir` after moving all entries on merge.
 *
 * @param srcDir - Source directory path to move.
 * @param destDir - Destination directory path.
 * @returns `true` if `srcDir` existed and was moved or merged; `false` if `srcDir` was missing.
 */
async function moveDirectoryMergingEntries(srcDir: string, destDir: string): Promise<boolean> {
    try {
        await lstat(srcDir);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            return false;
        }
        throw err;
    }

    await mkdir(path.dirname(destDir), { recursive: true });

    let destExists = true;
    try {
        await lstat(destDir);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            destExists = false;
        } else {
            throw err;
        }
    }

    if (!destExists) {
        await rename(srcDir, destDir);
        return true;
    }

    const entries = await readdir(srcDir);
    for (const entry of entries) {
        const fromPath = path.join(srcDir, entry);
        let toPath = path.join(destDir, entry);
        let suffix = 1;
        while (true) {
            try {
                await lstat(toPath);
                toPath = path.join(destDir, `${entry}-merged-${suffix}`);
                suffix += 1;
            } catch {
                break;
            }
        }
        await rename(fromPath, toPath);
    }
    await rm(srcDir, { recursive: true, force: true });
    return true;
}

/**
 * Moves a bug's active `BugLog/<bugId>` directory into `BugLog/archive/<bugId>`, merging entries if an archive already exists.
 *
 * @param repoPath - Repository or workspace root containing the `BugLog` directory.
 * @param bugIdInput - ZenTao bug ID to archive.
 * @returns `true` if an active bug log directory existed and was archived; `false` otherwise.
 */
export async function archiveBugLogDirectory(
    repoPath: string,
    bugIdInput: BugId | number,
): Promise<boolean> {
    const bugId = toBugId(bugIdInput, 'bugId');
    const resolvedRepo = path.resolve(repoPath);
    const activeBugDir = path.join(resolvedRepo, 'BugLog', String(bugId));
    const archiveBugDir = path.join(
        resolvedRepo,
        'BugLog',
        BUGLOG_ARCHIVE_DIR_NAME,
        String(bugId),
    );
    return moveDirectoryMergingEntries(activeBugDir, archiveBugDir);
}

/**
 * Restores an archived bug's `BugLog/archive/<bugId>` directory back to `BugLog/<bugId>`, merging entries if the active directory already exists.
 *
 * @param repoPath - Repository or workspace root containing the `BugLog` directory.
 * @param bugIdInput - ZenTao bug ID to restore.
 * @returns `true` if an archived bug log directory existed and was restored; `false` otherwise.
 */
export async function restoreArchivedBugLogDirectory(
    repoPath: string,
    bugIdInput: BugId | number,
): Promise<boolean> {
    const bugId = toBugId(bugIdInput, 'bugId');
    const resolvedRepo = path.resolve(repoPath);
    const archiveBugDir = path.join(
        resolvedRepo,
        'BugLog',
        BUGLOG_ARCHIVE_DIR_NAME,
        String(bugId),
    );
    const activeBugDir = path.join(resolvedRepo, 'BugLog', String(bugId));
    return moveDirectoryMergingEntries(archiveBugDir, activeBugDir);
}

/**
 * Ensures `<worktreePath>/BugLog` is a directory symlink pointing to the canonical `<mainWorkspacePath>/BugLog` directory.
 * Creates missing parent directories, replaces stale symlinks pointing elsewhere, and throws if a non-symlink entry already exists at the target path.
 *
 * @param mainWorkspacePath - Main repository workspace path hosting the canonical `BugLog` directory.
 * @param worktreePath - Worktree directory path where the `BugLog` symlink should be created.
 * @returns A `LinkBugLogResult` describing the canonical main directory, symlink path, and whether a new symlink was created.
 */
export async function linkBugLogToWorktree(
    mainWorkspacePath: string,
    worktreePath: string,
): Promise<LinkBugLogResult> {
    if (typeof mainWorkspacePath !== 'string' || mainWorkspacePath.trim().length === 0) {
        throw new Error('mainWorkspacePath must be a non-empty string');
    }
    if (typeof worktreePath !== 'string' || worktreePath.trim().length === 0) {
        throw new Error('worktreePath must be a non-empty string');
    }

    const resolvedMain = path.resolve(mainWorkspacePath);
    const resolvedWorktree = path.resolve(worktreePath);
    const mainBugLogDir = path.join(resolvedMain, 'BugLog');
    const worktreeBugLogPath = path.join(resolvedWorktree, 'BugLog');

    await mkdir(mainBugLogDir, { recursive: true });
    await mkdir(resolvedWorktree, { recursive: true });

    const canonicalMainBugLog = await realpath(mainBugLogDir);

    let existingStat: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
        existingStat = await lstat(worktreeBugLogPath);
    } catch (err) {
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno !== 'ENOENT') {
            throw err;
        }
    }

    if (existingStat) {
        if (!existingStat.isSymbolicLink()) {
            throw new Error(
                `Cannot link BugLog at '${worktreeBugLogPath}': non-symlink entry already exists`,
            );
        }
        const rawTarget = await readlink(worktreeBugLogPath);
        const resolvedTarget = path.resolve(path.dirname(worktreeBugLogPath), rawTarget);
        const canonicalTarget = await realpath(resolvedTarget).catch(() => resolvedTarget);
        if (canonicalTarget === canonicalMainBugLog) {
            return {
                mainBugLogDir: canonicalMainBugLog,
                worktreeBugLogPath,
                created: false,
            };
        }
        await rm(worktreeBugLogPath, { force: true });
    }

    await symlink(canonicalMainBugLog, worktreeBugLogPath, 'dir');
    return {
        mainBugLogDir: canonicalMainBugLog,
        worktreeBugLogPath,
        created: true,
    };
}
