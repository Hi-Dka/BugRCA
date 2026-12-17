export interface StorageConfig {
    dbPath?: string | undefined;
    wal?: boolean | undefined;
    foreignKeys?: boolean | undefined;
    busyTimeout?: number | undefined;
}

export interface ResolvedStorageConfig {
    dbPath: string;
    wal: boolean;
    foreignKeys: boolean;
    busyTimeout: number;
}
