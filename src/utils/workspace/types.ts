/**
 * A single folder entry inside a VS Code `.code-workspace` configuration file.
 */
export interface WorkspaceFolderEntry {
    /** Absolute or workspace-relative path to the folder. */
    path: string;
    /** Optional display label shown in VS Code Explorer. */
    name?: string;
}

/**
 * Input folder specification when registering a directory in a `.code-workspace` file.
 */
export interface AddWorkspaceFolderInput {
    /** Target directory path to add. */
    path: string;
    /** Optional display name in VS Code Explorer. */
    name?: string | undefined;
}

/**
 * Parsed structure of a VS Code `.code-workspace` document.
 */
export interface WorkspaceDocument {
    folders: WorkspaceFolderEntry[];
    [key: string]: unknown;
}

/**
 * Optional behavior flags for {@link addWorkspaceFolder}.
 */
export interface AddWorkspaceFolderOptions {
    /** Create the `.code-workspace` file and parent directories if missing (defaults to `true`). */
    createIfMissing?: boolean | undefined;
}

/**
 * Result returned by {@link addWorkspaceFolder} and {@link removeWorkspaceFolder}.
 */
export interface WorkspaceUpdateResult {
    /** Normalized absolute path to the `.code-workspace` file. */
    workspacePath: string;
    /** Whether the file contents changed on disk. */
    changed: boolean;
    /** Resulting list of workspace folders. */
    folders: WorkspaceFolderEntry[];
}
