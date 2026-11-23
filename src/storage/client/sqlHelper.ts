import type { SQLInputValue } from 'node:sqlite';
import { isRecord } from '../../utils';
import { StorageError } from '../errors/StorageError';
import { type QueryOptions, type WhereClause } from '../types/QueryTypes';
import { type ResolvedStorageConfig, type StorageConfig } from '../types/StorageConfig';

const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function describeParamType(value: unknown): string {
    if (value === null) {
        return 'null';
    }
    if (Array.isArray(value)) {
        return 'array';
    }
    if (typeof value === 'number' && Number.isNaN(value)) {
        return 'NaN';
    }
    return typeof value;
}

export function validateIdentifier(name: string): string {
    if (typeof name !== 'string' || !IDENTIFIER_REGEX.test(name)) {
        throw new StorageError(`Invalid SQL identifier: "${String(name)}"`);
    }
    return name;
}

export function validateNonNegativeInteger(value: unknown, fieldName: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new StorageError(
            `Invalid ${fieldName}: expected a non-negative integer, got ${String(value)}`,
        );
    }
    return value;
}

function assertPlainObject(value: unknown, message: string): void {
    if (!isRecord(value)) {
        throw new StorageError(message);
    }
}

export function validateStorageConfig(config?: StorageConfig): ResolvedStorageConfig {
    if (config !== undefined) {
        assertPlainObject(config, 'StorageConfig must be an object');
    }

    const dbPath = config?.dbPath ?? 'data/app.db';
    if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
        throw new StorageError('StorageConfig.dbPath must be a non-empty string');
    }

    const wal = config?.wal ?? true;
    if (typeof wal !== 'boolean') {
        throw new StorageError('StorageConfig.wal must be a boolean');
    }

    const foreignKeys = config?.foreignKeys ?? true;
    if (typeof foreignKeys !== 'boolean') {
        throw new StorageError('StorageConfig.foreignKeys must be a boolean');
    }

    const busyTimeout = validateNonNegativeInteger(
        config?.busyTimeout ?? 5000,
        'StorageConfig.busyTimeout',
    );

    return {
        dbPath,
        wal,
        foreignKeys,
        busyTimeout,
    };
}

export function normalizeParam(val: unknown): SQLInputValue {
    if (val === null) {
        return null;
    }
    if (val === undefined) {
        throw new StorageError('SQL parameter cannot be undefined; omit the key or pass null');
    }
    if (typeof val === 'boolean') {
        return val ? 1 : 0;
    }
    if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
            throw new StorageError(`Invalid numeric SQL parameter: ${String(val)}`);
        }
        return val;
    }
    if (typeof val === 'bigint' || typeof val === 'string') {
        return val;
    }
    if (val instanceof Date) {
        if (Number.isNaN(val.getTime())) {
            throw new StorageError('Invalid Date SQL parameter');
        }
        return val.toISOString();
    }
    if (ArrayBuffer.isView(val)) {
        return val as NodeJS.ArrayBufferView;
    }
    throw new StorageError(`Unsupported SQL parameter type: ${describeParamType(val)}`);
}

export function normalizeParams(params: readonly unknown[]): SQLInputValue[] {
    if (!Array.isArray(params)) {
        throw new StorageError('SQL params must be an array');
    }
    return params.map(normalizeParam);
}

function extractValidatedEntries(
    data: unknown,
    emptyMessage: string,
): Array<[string, SQLInputValue]> {
    if (!isRecord(data)) {
        throw new StorageError('Record data must be a plain object');
    }
    const entries = Object.entries(data);
    if (entries.length === 0) {
        throw new StorageError(emptyMessage);
    }

    return entries.map(([key, value]) => {
        validateIdentifier(key);
        if (value === undefined) {
            throw new StorageError(
                `Value for column "${key}" cannot be undefined; omit the key or pass null explicitly`,
            );
        }
        return [key, normalizeParam(value)];
    });
}

function parseSortDirection(col: string, dir: unknown): 'ASC' | 'DESC' {
    if (typeof dir !== 'string') {
        throw new StorageError(
            `Invalid sort direction for column "${col}": expected ASC or DESC, got ${describeParamType(dir)}`,
        );
    }
    const upper = dir.toUpperCase();
    if (upper !== 'ASC' && upper !== 'DESC') {
        throw new StorageError(
            `Invalid sort direction "${dir}" for column "${col}": expected ASC or DESC`,
        );
    }
    return upper;
}

export function buildWhereClause(where?: WhereClause): {
    sql: string;
    params: SQLInputValue[];
} {
    if (where === undefined) {
        return { sql: '', params: [] };
    }
    if (!isRecord(where)) {
        throw new StorageError('WHERE clause must be a plain object');
    }

    const entries = Object.entries(where);
    if (entries.length === 0) {
        return { sql: '', params: [] };
    }

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    for (const [key, value] of entries) {
        validateIdentifier(key);
        if (value === undefined) {
            throw new StorageError(
                `WHERE condition for column "${key}" cannot be undefined; omit the key or pass null explicitly`,
            );
        }
        if (value === null) {
            conditions.push(`${key} IS NULL`);
        } else {
            conditions.push(`${key} = ?`);
            params.push(normalizeParam(value));
        }
    }

    return {
        sql: ` WHERE ${conditions.join(' AND ')}`,
        params,
    };
}

export function buildInsert(
    table: string,
    data: Record<string, unknown>,
): {
    sql: string;
    params: SQLInputValue[];
} {
    validateIdentifier(table);
    const entries = extractValidatedEntries(data, 'Cannot insert an empty record object');

    const columns: string[] = [];
    const placeholders: string[] = [];
    const params: SQLInputValue[] = [];

    for (const [key, value] of entries) {
        columns.push(key);
        placeholders.push('?');
        params.push(value);
    }

    const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`;
    return { sql, params };
}

export function buildUpdate(
    table: string,
    data: Record<string, unknown>,
    where?: WhereClause,
): {
    sql: string;
    params: SQLInputValue[];
} {
    validateIdentifier(table);
    const entries = extractValidatedEntries(data, 'Cannot update with an empty record object');

    const setClauses: string[] = [];
    const params: SQLInputValue[] = [];

    for (const [key, value] of entries) {
        setClauses.push(`${key} = ?`);
        params.push(value);
    }

    const wherePart = buildWhereClause(where);
    params.push(...wherePart.params);

    const sql = `UPDATE ${table} SET ${setClauses.join(', ')}${wherePart.sql}`;
    return { sql, params };
}

export function buildSelect(
    table: string,
    options?: QueryOptions,
): {
    sql: string;
    params: SQLInputValue[];
} {
    validateIdentifier(table);
    if (options !== undefined) {
        assertPlainObject(options, 'Query options must be a plain object');
    }

    let columnSql = '*';
    if (options?.columns !== undefined) {
        if (!Array.isArray(options.columns)) {
            throw new StorageError('Query columns must be an array of column names');
        }
        if (options.columns.length === 0) {
            throw new StorageError('Query columns cannot be empty when specified');
        }
        columnSql = options.columns.map(validateIdentifier).join(', ');
    }

    let sql = `SELECT ${columnSql} FROM ${table}`;
    const params: SQLInputValue[] = [];

    if (options?.where !== undefined) {
        const wherePart = buildWhereClause(options.where);
        sql += wherePart.sql;
        params.push(...wherePart.params);
    }

    if (options?.orderBy !== undefined) {
        if (typeof options.orderBy === 'string') {
            validateIdentifier(options.orderBy);
            sql += ` ORDER BY ${options.orderBy} ASC`;
        } else if (isRecord(options.orderBy)) {
            const entries = Object.entries(options.orderBy);
            if (entries.length === 0) {
                throw new StorageError('Query orderBy object cannot be empty');
            }
            const orderClauses = entries.map(([col, dir]) => {
                validateIdentifier(col);
                const direction = parseSortDirection(col, dir);
                return `${col} ${direction}`;
            });
            sql += ` ORDER BY ${orderClauses.join(', ')}`;
        } else {
            throw new StorageError(
                'Query orderBy must be a column name string or column-direction map',
            );
        }
    }

    if (options?.limit !== undefined) {
        sql += ` LIMIT ?`;
        params.push(validateNonNegativeInteger(options.limit, 'query limit'));
    }

    if (options?.offset !== undefined) {
        sql += ` OFFSET ?`;
        params.push(validateNonNegativeInteger(options.offset, 'query offset'));
    }

    return { sql, params };
}

export function buildDelete(
    table: string,
    where?: WhereClause,
): {
    sql: string;
    params: SQLInputValue[];
} {
    validateIdentifier(table);
    const wherePart = buildWhereClause(where);
    const sql = `DELETE FROM ${table}${wherePart.sql}`;
    return { sql, params: wherePart.params };
}
