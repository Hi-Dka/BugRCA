import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isRecord } from '@bugrca/shared';
import {
    type AddWorkspaceFolderInput,
    type AddWorkspaceFolderOptions,
    type WorkspaceDocument,
    type WorkspaceFolderEntry,
    type WorkspaceUpdateResult,
} from './types';

/**
 * Error thrown when validating, parsing, or updating a VS Code `.code-workspace` file fails.
 */
export class WorkspaceError extends Error {
    constructor(
        message: string,
        public readonly code: 'VALIDATION_ERROR' | 'PARSE_ERROR' | 'NOT_FOUND' | 'IO_ERROR',
        public readonly rawError?: unknown,
    ) {
        super(message, rawError !== undefined ? { cause: rawError } : undefined);
        this.name = 'WorkspaceError';
    }
}

const fileLocks = new Map<string, Promise<void>>();

async function withWorkspaceLock<T>(workspacePath: string, task: () => Promise<T>): Promise<T> {
    const previous = fileLocks.get(workspacePath) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = previous.then(
        () => current,
        () => current,
    );
    fileLocks.set(workspacePath, tail);

    await previous.catch(() => undefined);
    try {
        return await task();
    } finally {
        release();
        if (fileLocks.get(workspacePath) === tail) {
            fileLocks.delete(workspacePath);
        }
    }
}

/**
 * Strips `//` line comments, `/* *\/` block comments, and trailing commas outside JSON strings.
 */
export function stripJsonc(input: string): string {
    let withoutComments = '';
    let inString = false;
    let escaped = false;

    for (let i = 0; i < input.length; i++) {
        const ch = input[i]!;
        const next = input[i + 1];

        if (inString) {
            withoutComments += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }

        if (ch === '"') {
            inString = true;
            withoutComments += ch;
            continue;
        }

        if (ch === '/' && next === '/') {
            i += 2;
            while (i < input.length && input[i] !== '\n') {
                i++;
            }
            if (i < input.length && input[i] === '\n') {
                withoutComments += '\n';
            }
            continue;
        }

        if (ch === '/' && next === '*') {
            i += 2;
            let closed = false;
            while (i < input.length) {
                if (input[i] === '*' && input[i + 1] === '/') {
                    i += 1;
                    closed = true;
                    break;
                }
                i++;
            }
            if (!closed) {
                throw new WorkspaceError('Unterminated block comment in workspace file', 'PARSE_ERROR');
            }
            continue;
        }

        withoutComments += ch;
    }

    let result = '';
    inString = false;
    escaped = false;

    for (let i = 0; i < withoutComments.length; i++) {
        const ch = withoutComments[i]!;

        if (inString) {
            result += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }

        if (ch === '"') {
            inString = true;
            result += ch;
            continue;
        }

        if (ch === ',') {
            let lookahead = i + 1;
            while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead]!)) {
                lookahead++;
            }
            const nextNonWs = withoutComments[lookahead];
            if (nextNonWs === ']' || nextNonWs === '}') {
                continue;
            }
        }

        result += ch;
    }

    return result;
}

function validateAbsoluteFilePath(filePath: unknown, fieldName: string): string {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
        throw new WorkspaceError(`${fieldName} must be a non-empty string`, 'VALIDATION_ERROR');
    }
    if (!path.isAbsolute(filePath)) {
        throw new WorkspaceError(
            `${fieldName} must be an absolute path: ${filePath}`,
            'VALIDATION_ERROR',
        );
    }
    return path.resolve(filePath);
}

function parseWorkspaceContent(raw: string, workspacePath: string): WorkspaceDocument {
    let parsed: unknown;
    try {
        const cleanJson = stripJsonc(raw);
        parsed = JSON.parse(cleanJson);
    } catch (err) {
        if (err instanceof WorkspaceError) {
            throw err;
        }
        throw new WorkspaceError(
            `Failed to parse workspace file '${workspacePath}' as JSON/JSONC`,
            'PARSE_ERROR',
            err,
        );
    }

    if (!isRecord(parsed)) {
        throw new WorkspaceError(
            `Workspace file '${workspacePath}' must contain a JSON object`,
            'PARSE_ERROR',
        );
    }

    const rawFolders = parsed['folders'];
    if (rawFolders !== undefined && !Array.isArray(rawFolders)) {
        throw new WorkspaceError(
            `Workspace file '${workspacePath}' field 'folders' must be an array`,
            'PARSE_ERROR',
        );
    }

    const folders: WorkspaceFolderEntry[] = [];
    if (Array.isArray(rawFolders)) {
        for (let i = 0; i < rawFolders.length; i++) {
            const item = rawFolders[i];
            if (!isRecord(item) || typeof item['path'] !== 'string' || item['path'].trim().length === 0) {
                throw new WorkspaceError(
                    `Workspace file '${workspacePath}' has invalid folders[${i}] entry`,
                    'PARSE_ERROR',
                );
            }
            const entry: WorkspaceFolderEntry = { path: item['path'] };
            if (typeof item['name'] === 'string' && item['name'].length > 0) {
                entry.name = item['name'];
            }
            folders.push(entry);
        }
    }

    return {
        ...parsed,
        folders,
    };
}

async function readWorkspaceIfExists(
    workspacePath: string,
): Promise<{ exists: true; doc: WorkspaceDocument } | { exists: false }> {
    try {
        const raw = await readFile(workspacePath, 'utf8');
        return { exists: true, doc: parseWorkspaceContent(raw, workspacePath) };
    } catch (err) {
        if (err instanceof WorkspaceError) {
            throw err;
        }
        const errno = (err as { code?: unknown } | null)?.code;
        if (errno === 'ENOENT') {
            return { exists: false };
        }
        throw new WorkspaceError(
            `Failed to read workspace file '${workspacePath}'`,
            'IO_ERROR',
            err,
        );
    }
}

async function writeWorkspaceAtomically(
    workspacePath: string,
    doc: WorkspaceDocument,
): Promise<void> {
    const dir = path.dirname(workspacePath);
    const tempPath = path.join(dir, `.${path.basename(workspacePath)}.${randomUUID()}.tmp`);

    try {
        await mkdir(dir, { recursive: true });
        await writeFile(tempPath, `${JSON.stringify(doc, null, 4)}\n`, 'utf8');
        await rename(tempPath, workspacePath);
    } catch (err) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw new WorkspaceError(
            `Failed to write workspace file '${workspacePath}'`,
            'IO_ERROR',
            err,
        );
    }
}

function normalizeFolderPath(folderPath: string, workspaceDir: string): string {
    return path.resolve(workspaceDir, folderPath);
}

/**
 * Adds a folder entry to a VS Code `.code-workspace` file idempotently.
 * Uses normalized path matching to avoid duplicates, supports JSONC inputs, and
 * serializes concurrent updates per file with atomic temporary-file replacement.
 *
 * @param workspacePath - Absolute path to the `.code-workspace` file.
 * @param folder - Folder entry (`path` and optional `name`) to register.
 * @param options - Optional creation behavior (`createIfMissing` defaults to `true`).
 * @returns Update summary indicating whether the file changed and its resulting folders.
 */
export async function addWorkspaceFolder(
    workspacePath: string,
    folder: AddWorkspaceFolderInput,
    options: AddWorkspaceFolderOptions = {},
): Promise<WorkspaceUpdateResult> {
    const resolvedWorkspace = validateAbsoluteFilePath(workspacePath, 'workspacePath');
    if (typeof folder?.path !== 'string' || folder.path.trim().length === 0) {
        throw new WorkspaceError('folder.path must be a non-empty string', 'VALIDATION_ERROR');
    }
    const workspaceDir = path.dirname(resolvedWorkspace);
    const targetNormalized = normalizeFolderPath(folder.path, workspaceDir);
    const trimmedName = folder.name?.trim();
    const createIfMissing = options.createIfMissing ?? true;

    return withWorkspaceLock(resolvedWorkspace, async () => {
        const loaded = await readWorkspaceIfExists(resolvedWorkspace);
        let doc: WorkspaceDocument;
        let isNewFile = false;

        if (loaded.exists) {
            doc = loaded.doc;
        } else {
            if (!createIfMissing) {
                throw new WorkspaceError(
                    `Workspace file does not exist: ${resolvedWorkspace}`,
                    'NOT_FOUND',
                );
            }
            doc = { folders: [] };
            isNewFile = true;
        }

        const existingIndex = doc.folders.findIndex(
            (entry) => normalizeFolderPath(entry.path, workspaceDir) === targetNormalized,
        );

        let changed = isNewFile;
        if (existingIndex >= 0) {
            const existing = doc.folders[existingIndex]!;
            if (trimmedName !== undefined && trimmedName.length > 0 && existing.name !== trimmedName) {
                doc.folders[existingIndex] = {
                    path: existing.path,
                    name: trimmedName,
                };
                changed = true;
            }
        } else {
            const entry: WorkspaceFolderEntry = { path: folder.path };
            if (trimmedName !== undefined && trimmedName.length > 0) {
                entry.name = trimmedName;
            }
            doc.folders.push(entry);
            changed = true;
        }

        if (changed) {
            await writeWorkspaceAtomically(resolvedWorkspace, doc);
        }

        return {
            workspacePath: resolvedWorkspace,
            changed,
            folders: doc.folders.map((entry) => ({ ...entry })),
        };
    });
}

/**
 * Removes all folder entries matching `folderPath` (by normalized path) from a `.code-workspace`
 * file while preserving unrelated folders and workspace settings. Succeeds idempotently if the
 * workspace file or folder entry does not exist.
 *
 * @param workspacePath - Absolute path to the `.code-workspace` file.
 * @param folderPath - Folder path to remove.
 * @returns Update summary indicating whether any matching entry was removed.
 */
export async function removeWorkspaceFolder(
    workspacePath: string,
    folderPath: string,
): Promise<WorkspaceUpdateResult> {
    const resolvedWorkspace = validateAbsoluteFilePath(workspacePath, 'workspacePath');
    if (typeof folderPath !== 'string' || folderPath.trim().length === 0) {
        throw new WorkspaceError('folderPath must be a non-empty string', 'VALIDATION_ERROR');
    }
    const workspaceDir = path.dirname(resolvedWorkspace);
    const targetNormalized = normalizeFolderPath(folderPath, workspaceDir);

    return withWorkspaceLock(resolvedWorkspace, async () => {
        const loaded = await readWorkspaceIfExists(resolvedWorkspace);
        if (!loaded.exists) {
            return {
                workspacePath: resolvedWorkspace,
                changed: false,
                folders: [],
            };
        }

        const { doc } = loaded;
        const filtered = doc.folders.filter(
            (entry) => normalizeFolderPath(entry.path, workspaceDir) !== targetNormalized,
        );
        const changed = filtered.length !== doc.folders.length;

        if (changed) {
            doc.folders = filtered;
            await writeWorkspaceAtomically(resolvedWorkspace, doc);
        }

        return {
            workspacePath: resolvedWorkspace,
            changed,
            folders: doc.folders.map((entry) => ({ ...entry })),
        };
    });
}
