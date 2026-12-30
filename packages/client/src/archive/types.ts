/**
 * Supported archive formats handled by the archive extraction utility.
 */
export type ArchiveFormat =
    | 'tar'
    | 'tar.zst'
    | 'tar.gz'
    | 'tar.bz2'
    | 'tar.xz'
    | 'zip'
    | 'zst';

/**
 * Standardized classification of archive extraction and consolidation errors.
 */
export type ArchiveErrorKind =
    | 'validation'
    | 'unsupported_format'
    | 'unsafe_path'
    | 'spawn'
    | 'timeout'
    | 'aborted'
    | 'command_failed'
    | 'io_error';

/**
 * Options controlling archive extraction subprocess execution and format selection.
 */
export interface ExtractArchiveOptions {
    /** Explicit archive format override; inferred from `archivePath` extension when omitted. */
    format?: ArchiveFormat | undefined;
    /** Optional maximum execution time per subprocess call in milliseconds (defaults to `300_000`). */
    timeoutMs?: number | undefined;
    /** Optional cancellation signal to abort running extraction commands immediately. */
    signal?: AbortSignal | undefined;
    /** Override binary names for testing or non-standard environments. */
    commands?: {
        tar?: string | undefined;
        unzip?: string | undefined;
        zstd?: string | undefined;
    } | undefined;
}

/**
 * Result returned after safely extracting an archive into `destDir`.
 */
export interface ExtractArchiveResult {
    archivePath: string;
    destDir: string;
    format: ArchiveFormat;
    extractedFileCount: number;
}

/**
 * Options for discovering and consolidating `logcat` directories inside an extracted archive.
 */
export interface ConsolidateLogcatOptions {
    /** Optional maximum execution time per inner `.zip` extraction in milliseconds. */
    timeoutMs?: number | undefined;
    /** Optional cancellation signal to abort inner logcat consolidation immediately. */
    signal?: AbortSignal | undefined;
    /** Override `unzip` executable name for testing. */
    unzipCommand?: string | undefined;
}

/**
 * Summary of wall-clock and cold-boot timestamps extracted from consolidated `tmp/*.log` filenames.
 */
export interface LogcatTimestampSummary {
    /** Earliest wall-clock timestamp (`YYYYMMDD-HHmmss`, year >= 2000) if present. */
    wallClockStart?: string;
    /** Latest wall-clock timestamp (`YYYYMMDD-HHmmss`, year >= 2000) if present. */
    wallClockEnd?: string;
    /** Count of pre-sync cold-boot files (for example `19700101-*`, year < 2000). */
    unsyncedFileCount: number;
}

/**
 * Result produced for each discovered `logcat` directory after unpacking into `<logcatDir>/tmp/`.
 */
export interface ConsolidatedLogcatSummary {
    /** Path to the discovered `logcat` directory. */
    logcatDir: string;
    /** Path to the consolidated `<logcatDir>/tmp` directory holding `.log` files. */
    tmpDir: string;
    /** Total number of consolidated files placed inside `tmpDir`. */
    fileCount: number;
    /** Number of files renamed with `-2`, `-3`, ... suffixes due to filename collisions. */
    renamedCollisions: number;
    /** Number of nested `.zip` archives unpacked. */
    unpackedZipCount: number;
    /** Timestamp range summary inferred from consolidated `.log` filenames. */
    timestamps: LogcatTimestampSummary;
}
