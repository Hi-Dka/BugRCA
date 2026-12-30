export const SORT_DIRECTIONS = ['ASC', 'DESC', 'asc', 'desc'] as const;
export type SortDirection = (typeof SORT_DIRECTIONS)[number];

export type PrimitiveValue = string | number | bigint | boolean | null | Uint8Array;

export type SqlValue = PrimitiveValue | Date | NodeJS.ArrayBufferView;

export type SqlRecord = Record<string, SqlValue>;

type IsOptionalProperty<T, K extends keyof T> = string extends K
    ? false
    : Record<never, never> extends Pick<T, K>
      ? true
      : false;

export type ValidSqlRecord<T> = {
    [K in keyof T]: IsOptionalProperty<T, K> extends true ? SqlValue | undefined : SqlValue;
};

export type WhereClause = Record<string, SqlValue>;

/**
 * Options controlling filtering, ordering, pagination, and column projection for `StorageClient.query`.
 */
export interface QueryOptions {
    /**
     * Key-value equality filter conditions.
     */
    where?: WhereClause | undefined;
    /**
     * Ordering criteria: column name string or Record<column, 'ASC' | 'DESC'>.
     */
    orderBy?: Record<string, SortDirection> | string | undefined;
    /**
     * Maximum number of rows to retrieve.
     */
    limit?: number | undefined;
    /**
     * Number of rows to skip.
     */
    offset?: number | undefined;
    /**
     * Specific column names to select. Defaults to '*' if omitted.
     */
    columns?: readonly string[] | undefined;
}

/**
 * Execution summary returned by `StorageClient.run` for non-query SQL statements.
 */
export interface RunResult {
    /**
     * Number of rows affected by the execution.
     */
    changes: number | bigint;
    /**
     * Last inserted rowid, if an INSERT occurred.
     */
    lastInsertRowid: number | bigint;
}
