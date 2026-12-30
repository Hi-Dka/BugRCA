import { asRecord, logger, parseInteger } from '../../utils';
import { StorageError } from '../errors/StorageError';
import { type StorageClient } from './StorageClient';

const log = logger.tag('StorageMigration');

/**
 * Declarative schema migration step versioned via SQLite `PRAGMA user_version`.
 */
export interface StorageMigration {
    /** Strictly positive, monotonically increasing target schema version. */
    readonly version: number;
    /** Short human-readable identifier used in logs and error messages. */
    readonly name: string;
    /**
     * When `true`, temporarily disables `PRAGMA foreign_keys` outside the migration transaction
     * so table rebuilds do not trigger cascading deletes, then re-enables foreign keys and runs
     * `PRAGMA foreign_key_check` after commit.
     */
    readonly disableForeignKeys?: boolean | undefined;
    /** Migration logic executed inside a `BEGIN IMMEDIATE` transaction. */
    readonly up: (store: StorageClient) => void;
}

/**
 * Summary returned by {@link runStorageMigrations}.
 */
export interface StorageMigrationResult {
    readonly previousVersion: number;
    readonly currentVersion: number;
    readonly appliedVersions: readonly number[];
}

/**
 * Options for {@link runStorageMigrations}.
 */
export interface RunStorageMigrationsOptions {
    /** Whether foreign key enforcement is enabled on the target connection. Defaults to `true`. */
    readonly foreignKeysEnabled?: boolean | undefined;
}

/**
 * Reads the current SQLite `PRAGMA user_version` integer from `store`.
 *
 * @param store - Open `StorageClient` instance.
 * @returns Non-negative schema version integer.
 */
export function getStorageUserVersion(store: StorageClient): number {
    const rows = store.querySql('PRAGMA user_version', (raw, p) => {
        const record = asRecord(raw, p);
        return parseInteger(record['user_version'], `${p}.user_version`);
    });
    return rows[0] ?? 0;
}

/**
 * Sets SQLite `PRAGMA user_version` to a non-negative integer on `store`.
 *
 * @param store - Open `StorageClient` instance.
 * @param version - Non-negative integer schema version to persist.
 */
export function setStorageUserVersion(store: StorageClient, version: number): void {
    if (!Number.isInteger(version) || version < 0) {
        throw new StorageError(`Schema version must be a non-negative integer, got ${version}`);
    }
    store.exec(`PRAGMA user_version = ${version};`);
}

function validateMigrations(migrations: readonly StorageMigration[]): void {
    let prevVersion = 0;
    for (const migration of migrations) {
        if (!Number.isInteger(migration.version) || migration.version <= 0) {
            throw new StorageError(
                `Migration "${migration.name}" version must be a positive integer, got ${migration.version}`,
            );
        }
        if (migration.version <= prevVersion) {
            throw new StorageError(
                `Migrations must have strictly ascending versions; "${migration.name}" (${migration.version}) follows ${prevVersion}`,
            );
        }
        if (typeof migration.name !== 'string' || migration.name.trim().length === 0) {
            throw new StorageError(`Migration v${migration.version} must have a non-empty name`);
        }
        if (typeof migration.up !== 'function') {
            throw new StorageError(`Migration v${migration.version} must provide an up() function`);
        }
        prevVersion = migration.version;
    }
}

/**
 * Applies pending {@link StorageMigration} steps in ascending `version` order using SQLite
 * `PRAGMA user_version` for version tracking. Each migration runs atomically inside a
 * `BEGIN IMMEDIATE` transaction that also advances `user_version`.
 *
 * Throws a {@link StorageError} if the database's `user_version` is newer than the highest
 * known migration, if a migration fails, or if a foreign-key check fails after a table rebuild.
 */
export function runStorageMigrations(
    store: StorageClient,
    migrations: readonly StorageMigration[],
    options: RunStorageMigrationsOptions = {},
): StorageMigrationResult {
    validateMigrations(migrations);

    const previousVersion = getStorageUserVersion(store);
    const latestVersion = migrations[migrations.length - 1]?.version ?? 0;

    if (previousVersion > latestVersion) {
        throw new StorageError(
            `Database schema version (${previousVersion}) is newer than supported version (${latestVersion})`,
        );
    }

    const pending = migrations.filter((m) => m.version > previousVersion);
    if (pending.length === 0) {
        return {
            previousVersion,
            currentVersion: previousVersion,
            appliedVersions: [],
        };
    }

    const foreignKeysEnabled = options.foreignKeysEnabled ?? true;
    const appliedVersions: number[] = [];

    for (const migration of pending) {
        const toggleFk = migration.disableForeignKeys === true && foreignKeysEnabled;
        if (toggleFk) {
            store.exec('PRAGMA foreign_keys = OFF;');
        }

        try {
            store.transaction(() => {
                migration.up(store);
                setStorageUserVersion(store, migration.version);
            });
        } finally {
            if (toggleFk) {
                store.exec('PRAGMA foreign_keys = ON;');
            }
        }

        if (toggleFk) {
            const violations = store.querySql('PRAGMA foreign_key_check', (raw) => raw);
            if (violations.length > 0) {
                throw new StorageError(
                    `Foreign key check failed after migration v${migration.version} (${migration.name}): ${JSON.stringify(violations)}`,
                );
            }
        }

        appliedVersions.push(migration.version);
        log.info(`Applied SQLite migration v${migration.version}: ${migration.name}`);
    }

    return {
        previousVersion,
        currentVersion: appliedVersions[appliedVersions.length - 1] ?? previousVersion,
        appliedVersions,
    };
}
