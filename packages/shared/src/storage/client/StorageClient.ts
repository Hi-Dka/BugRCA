import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { ParseError, parseArray, type Parser } from '../../utils';
import { logger } from '../../utils/logger';
import { StorageError } from '../errors/StorageError';
import { type ResolvedStorageConfig, type StorageConfig } from '../types/StorageConfig';
import {
    type QueryOptions,
    type RunResult,
    type SqlValue,
    type ValidSqlRecord,
    type WhereClause,
} from '../types/QueryTypes';
import {
    buildDelete,
    buildInsert,
    buildSelect,
    buildUpdate,
    normalizeParams,
    validateStorageConfig,
} from './sqlHelper';
import {
    getStorageUserVersion,
    runStorageMigrations,
    type StorageMigration,
    type StorageMigrationResult,
} from './migrations';

const log = logger.tag('StorageClient');

/**
 * Validates that a SQL statement is a non-empty string.
 * Throws a `StorageError` when `sql` is not a string or contains only whitespace.
 *
 * @param sql - Raw SQL statement string to validate.
 */
function assertNonEmptySql(sql: string): void {
    if (typeof sql !== 'string' || sql.trim().length === 0) {
        throw new StorageError('SQL statement must be a non-empty string');
    }
}

/**
 * Validates that a query row parser is a callable function.
 * Throws a `StorageError` when `parser` is not a function.
 *
 * @param parser - Candidate parser value to validate.
 */
function assertParser(parser: unknown): void {
    if (typeof parser !== 'function') {
        throw new StorageError('Query parser must be a function');
    }
}

/**
 * Synchronous SQLite storage client wrapping Node's `DatabaseSync` with validated query builders, row parsing, and transaction management.
 */
export class StorageClient {
    protected readonly db: DatabaseSync;
    protected readonly config: ResolvedStorageConfig;
    private closed = false;

    /**
     * Opens a SQLite database connection and applies configured PRAGMA settings.
     * Creates parent directories for file-backed databases when missing, configures WAL mode, foreign keys, and busy timeout, and wraps initialization errors in `StorageError`.
     *
     * @param config - Optional storage configuration overriding default database path and PRAGMA settings.
     */
    constructor(config?: StorageConfig) {
        this.config = validateStorageConfig(config);
        const { dbPath } = this.config;

        try {
            if (dbPath !== ':memory:') {
                const dir = path.dirname(dbPath);
                if (dir && dir !== '.' && !fs.existsSync(dir)) {
                    fs.mkdirSync(dir, { recursive: true });
                }
            }

            this.db = new DatabaseSync(dbPath);

            if (this.config.wal && dbPath !== ':memory:') {
                this.db.exec('PRAGMA journal_mode = WAL;');
            }
            if (this.config.foreignKeys) {
                this.db.exec('PRAGMA foreign_keys = ON;');
            }
            this.db.exec(`PRAGMA busy_timeout = ${this.config.busyTimeout};`);

            log.info(`StorageClient initialized at: ${dbPath}`);
        } catch (err) {
            log.error(`Failed to initialize database at ${dbPath}: ${String(err)}`);
            throw StorageError.fromError(err);
        }
    }

    /**
     * Inserts a single validated record into the specified table.
     * Ensures the connection is open and wraps SQLite or validation failures in `StorageError`.
     *
     * @param table - Target SQLite table name.
     * @param data - Column-value map representing the row to insert.
     * @returns The `lastInsertRowid` of the newly inserted row.
     */
    insert<T extends ValidSqlRecord<T>>(table: string, data: T): number | bigint {
        this.ensureOpen();
        try {
            const { sql, params } = buildInsert(table, data);
            const stmt = this.db.prepare(sql);
            const res = stmt.run(...params);
            return res.lastInsertRowid;
        } catch (err) {
            log.error(`Failed to insert into ${table}: ${String(err)}`);
            throw StorageError.fromError(err);
        }
    }

    /**
     * Inserts multiple records into the specified table atomically within a single transaction.
     * Throws a `StorageError` if `dataList` is not an array and returns early without starting a transaction when `dataList` is empty.
     *
     * @param table - Target SQLite table name.
     * @param dataList - Array of column-value records to insert.
     */
    insertMany<T extends ValidSqlRecord<T>>(table: string, dataList: readonly T[]): void {
        this.ensureOpen();
        if (!Array.isArray(dataList)) {
            throw new StorageError('insertMany dataList must be an array');
        }
        if (dataList.length === 0) {
            return;
        }
        this.transaction(() => {
            for (const item of dataList) {
                this.insert(table, item);
            }
        });
    }

    /**
     * Updates rows in the specified table matching an optional equality filter.
     * Ensures the connection is open and wraps SQLite or validation failures in `StorageError`.
     *
     * @param table - Target SQLite table name.
     * @param data - Column-value map of fields to update.
     * @param where - Optional column equality filter; updates all rows when omitted.
     * @returns The number of rows modified by the update.
     */
    update<T extends ValidSqlRecord<T>>(
        table: string,
        data: T,
        where?: WhereClause,
    ): number | bigint {
        this.ensureOpen();
        try {
            const { sql, params } = buildUpdate(table, data, where);
            const stmt = this.db.prepare(sql);
            const res = stmt.run(...params);
            return res.changes;
        } catch (err) {
            log.error(`Failed to update ${table}: ${String(err)}`);
            throw StorageError.fromError(err);
        }
    }

    /**
     * Queries rows from a table and validates each row with the provided parser.
     * Wraps SQL preparation and execution failures in `StorageError`, while letting `ParseError` propagate from row parsing.
     *
     * @param table - Target SQLite table name.
     * @param parser - Parser applied to each returned database row.
     * @param options - Optional filtering, projection, ordering, and pagination options.
     * @returns Array of parsed row objects.
     */
    query<T>(table: string, parser: Parser<T>, options?: QueryOptions): T[] {
        this.ensureOpen();
        assertParser(parser);
        let rows: unknown[];
        try {
            const { sql, params } = buildSelect(table, options);
            const stmt = this.db.prepare(sql);
            rows = stmt.all(...params);
        } catch (err) {
            log.error(`Failed to query table ${table}: ${String(err)}`);
            throw StorageError.fromError(err);
        }
        return this.parseRows(rows, parser, table);
    }

    /**
     * Queries at most one row from a table matching an optional equality filter.
     *
     * @param table - Target SQLite table name.
     * @param parser - Parser applied to the matched database row.
     * @param where - Optional column equality filter.
     * @returns The first parsed matching row, or `undefined` if no row matches.
     */
    queryOne<T>(table: string, parser: Parser<T>, where?: WhereClause): T | undefined {
        const results = this.query(table, parser, {
            ...(where !== undefined && { where }),
            limit: 1,
        });
        return results[0];
    }

    /**
     * Deletes rows from the specified table matching an optional equality filter.
     * Ensures the connection is open and wraps SQLite or validation failures in `StorageError`.
     *
     * @param table - Target SQLite table name.
     * @param where - Optional column equality filter; deletes all rows when omitted.
     * @returns The number of rows deleted.
     */
    delete(table: string, where?: WhereClause): number | bigint {
        this.ensureOpen();
        try {
            const { sql, params } = buildDelete(table, where);
            const stmt = this.db.prepare(sql);
            const res = stmt.run(...params);
            return res.changes;
        } catch (err) {
            log.error(`Failed to delete from ${table}: ${String(err)}`);
            throw StorageError.fromError(err);
        }
    }

    /**
     * Executes one or more raw SQL statements directly against the database without returning rows.
     * Validates that `sql` is non-empty and wraps execution failures in `StorageError`.
     *
     * @param sql - Raw SQL statement string to execute.
     */
    exec(sql: string): void {
        this.ensureOpen();
        assertNonEmptySql(sql);
        try {
            this.db.exec(sql);
        } catch (err) {
            log.error(`Failed to execute SQL: ${String(err)}`);
            throw StorageError.fromError(err);
        }
    }

    /**
     * Executes a parameterized SQL statement that does not return rows.
     * Normalizes bound parameters before execution and wraps failures in `StorageError`.
     *
     * @param sql - Parameterized SQL statement string to run.
     * @param params - Optional positional parameter values bound to the statement.
     * @returns An object containing `changes` and `lastInsertRowid` from the execution.
     */
    run(sql: string, params: readonly SqlValue[] = []): RunResult {
        this.ensureOpen();
        try {
            assertNonEmptySql(sql);
            const normalized = normalizeParams(params);
            const stmt = this.db.prepare(sql);
            const res = stmt.run(...normalized);
            return {
                changes: res.changes,
                lastInsertRowid: res.lastInsertRowid,
            };
        } catch (err) {
            log.error(`Failed to run statement: ${String(err)}`);
            throw StorageError.fromError(err);
        }
    }

    /**
     * Executes a parameterized raw SQL query and parses all returned rows.
     * Wraps SQL validation and execution failures in `StorageError`, while letting `ParseError` propagate from row parsing.
     *
     * @param sql - Parameterized SQL query string to execute.
     * @param parser - Parser applied to each returned database row.
     * @param params - Optional positional parameter values bound to the query.
     * @returns Array of parsed row objects.
     */
    querySql<T>(sql: string, parser: Parser<T>, params: readonly SqlValue[] = []): T[] {
        this.ensureOpen();
        assertParser(parser);
        let rows: unknown[];
        try {
            assertNonEmptySql(sql);
            const normalized = normalizeParams(params);
            const stmt = this.db.prepare(sql);
            rows = stmt.all(...normalized);
        } catch (err) {
            log.error(`Failed to query SQL: ${String(err)}`);
            throw StorageError.fromError(err);
        }
        return this.parseRows(rows, parser, 'rows');
    }

    /**
     * Executes a synchronous callback inside a `BEGIN IMMEDIATE` SQLite transaction.
     * Commits on success or rolls back on failure, rethrowing `ParseError` directly and wrapping other errors in `StorageError`.
     *
     * @param fn - Synchronous callback to run within the transaction.
     * @returns The value returned by `fn`.
     */
    transaction<T>(fn: () => T): T {
        this.ensureOpen();
        if (typeof fn !== 'function') {
            throw new StorageError('Transaction callback must be a function');
        }
        this.db.exec('BEGIN IMMEDIATE;');
        try {
            const result = fn();
            this.db.exec('COMMIT;');
            return result;
        } catch (err) {
            try {
                this.db.exec('ROLLBACK;');
            } catch (rollbackErr) {
                log.warn(`Rollback failed: ${String(rollbackErr)}`);
            }
            if (err instanceof ParseError) {
                throw err;
            }
            throw StorageError.fromError(err);
        }
    }

    /**
     * Reads the database's current SQLite `PRAGMA user_version` schema version.
     *
     * @returns Non-negative integer schema version.
     */
    getUserVersion(): number {
        this.ensureOpen();
        return getStorageUserVersion(this);
    }

    /**
     * Applies pending schema migrations in ascending version order using SQLite `PRAGMA user_version`.
     *
     * @param migrations - Ordered list of {@link StorageMigration} definitions.
     * @returns A {@link StorageMigrationResult} summarizing previous, current, and applied versions.
     */
    migrate(migrations: readonly StorageMigration[]): StorageMigrationResult {
        this.ensureOpen();
        return runStorageMigrations(this, migrations, {
            foreignKeysEnabled: this.config.foreignKeys,
        });
    }

    /**
     * Closes the underlying SQLite database connection if it is currently open.
     */
    close(): void {
        if (!this.closed) {
            log.info('Closing database connection');
            this.db.close();
            this.closed = true;
        }
    }

    /**
     * Reports whether the underlying SQLite database connection is still open.
     *
     * @returns `true` if the connection has not been closed, otherwise `false`.
     */
    isOpen(): boolean {
        return !this.closed;
    }

    /**
     * Verifies that the database connection is open, throwing a `StorageError` if it has been closed.
     */
    protected ensureOpen(): void {
        if (this.closed) {
            throw new StorageError('Database connection is closed');
        }
    }

    /**
     * Parses an array of raw SQLite rows using the given element parser and logs any parsing error.
     *
     * @param rows - Raw row values returned by SQLite.
     * @param parser - Parser applied to each row element.
     * @param pathPrefix - Path label used in error reporting for parsed rows.
     * @returns Array of validated and parsed rows.
     */
    private parseRows<T>(rows: unknown[], parser: Parser<T>, pathPrefix: string): T[] {
        try {
            return parseArray(parser)(rows, pathPrefix);
        } catch (err) {
            log.error(`Failed to parse rows at ${pathPrefix}: ${String(err)}`);
            throw err;
        }
    }
}
