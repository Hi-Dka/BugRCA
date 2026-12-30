/**
 * User-supplied configuration options for initializing a `StorageClient` SQLite connection.
 */
export interface StorageConfig {
    dbPath?: string | undefined;
    wal?: boolean | undefined;
    foreignKeys?: boolean | undefined;
    busyTimeout?: number | undefined;
}

/**
 * Normalized storage configuration with all optional `StorageConfig` fields resolved to concrete values.
 */
export interface ResolvedStorageConfig {
    dbPath: string;
    wal: boolean;
    foreignKeys: boolean;
    busyTimeout: number;
}
