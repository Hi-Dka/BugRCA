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

const log = logger.tag('StorageClient');

function assertNonEmptySql(sql: string): void {
    if (typeof sql !== 'string' || sql.trim().length === 0) {
        throw new StorageError('SQL statement must be a non-empty string');
    }
}

function assertParser(parser: unknown): void {
    if (typeof parser !== 'function') {
        throw new StorageError('Query parser must be a function');
    }
}

export class StorageClient {
    protected readonly db: DatabaseSync;
    protected readonly config: ResolvedStorageConfig;
    private closed = false;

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

    queryOne<T>(table: string, parser: Parser<T>, where?: WhereClause): T | undefined {
        const results = this.query(table, parser, {
            ...(where !== undefined && { where }),
            limit: 1,
        });
        return results[0];
    }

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

    close(): void {
        if (!this.closed) {
            log.info('Closing database connection');
            this.db.close();
            this.closed = true;
        }
    }

    isOpen(): boolean {
        return !this.closed;
    }

    protected ensureOpen(): void {
        if (this.closed) {
            throw new StorageError('Database connection is closed');
        }
    }

    private parseRows<T>(rows: unknown[], parser: Parser<T>, pathPrefix: string): T[] {
        try {
            return parseArray(parser)(rows, pathPrefix);
        } catch (err) {
            log.error(`Failed to parse rows at ${pathPrefix}: ${String(err)}`);
            throw err;
        }
    }
}
