import {
    ParseError,
    assertPositiveInteger,
    parseNumber,
    parseString,
    type Parser,
} from '../../utils';

const SQLITE_DATE_REGEX =
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Parses a SQLite boolean column stored as a boolean or integer `0`/`1`.
 * Throws a `ParseError` when `value` is neither a boolean nor `0` or `1`.
 *
 * @param value - Raw SQLite column value to parse.
 * @param path - Field path used in `ParseError` diagnostics.
 * @returns The parsed boolean value.
 */
export const parseSqliteBoolean: Parser<boolean> = (value: unknown, path: string): boolean => {
    if (typeof value === 'boolean') {
        return value;
    }
    if (value === 0 || value === 1) {
        return value === 1;
    }
    throw new ParseError(path, 'boolean or 0/1', value);
};

/**
 * Parses a SQLite numeric column as a JavaScript safe integer.
 * Throws a `ParseError` if `value` is not a number or not a safe integer.
 *
 * @param value - Raw SQLite column value to parse.
 * @param path - Field path used in `ParseError` diagnostics.
 * @returns The validated safe integer.
 */
export const parseSqliteInteger: Parser<number> = (value: unknown, path: string): number => {
    const num = parseNumber(value, path);
    if (!Number.isSafeInteger(num)) {
        throw new ParseError(path, 'safe integer', value);
    }
    return num;
};

/**
 * Parses a SQLite numeric column as a positive safe integer.
 * Throws a `ParseError` if `value` is not a positive safe integer.
 *
 * @param value - Raw SQLite column value to parse.
 * @param path - Field path used in `ParseError` diagnostics.
 * @returns The validated positive safe integer.
 */
export const parseSqlitePositiveInteger: Parser<number> = (value: unknown, path: string): number =>
    assertPositiveInteger(parseNumber(value, path), path);

/**
 * Parses an ISO-8601 or SQLite date-time string column into a valid `Date` instance.
 * Throws a `ParseError` if `value` does not match expected date format or yields an invalid date.
 *
 * @param value - Raw SQLite column value to parse.
 * @param path - Field path used in `ParseError` diagnostics.
 * @returns The parsed `Date` object.
 */
export const parseSqliteDate: Parser<Date> = (value: unknown, path: string): Date => {
    if (typeof value !== 'string' || !SQLITE_DATE_REGEX.test(value)) {
        throw new ParseError(path, 'ISO or SQLite date string', value);
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
        throw new ParseError(path, 'valid date string', value);
    }
    return parsed;
};

/**
 * Parses a SQLite BLOB column as a `Uint8Array`.
 * Throws a `ParseError` when `value` is not an instance of `Uint8Array`.
 *
 * @param value - Raw SQLite column value to parse.
 * @param path - Field path used in `ParseError` diagnostics.
 * @returns The validated `Uint8Array` blob.
 */
export const parseBlob: Parser<Uint8Array> = (value: unknown, path: string): Uint8Array => {
    if (!(value instanceof Uint8Array)) {
        throw new ParseError(path, 'Uint8Array', value);
    }
    return value;
};

/**
 * Creates a parser that decodes a JSON-encoded SQLite text column and validates it with `innerParser`.
 * Throws a `ParseError` when the column is not a string, contains invalid JSON, or fails `innerParser`.
 *
 * @param innerParser - Parser applied to the decoded JSON value.
 * @returns A `Parser<T>` for JSON-serialized SQLite columns.
 */
export function parseJsonColumn<T>(innerParser: Parser<T>): Parser<T> {
    return (value: unknown, path: string): T => {
        const text = parseString(value, path);
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            throw new ParseError(path, 'valid JSON string', value);
        }
        return innerParser(parsed, path);
    };
}

/**
 * Wraps a parser so that SQLite `null` values pass through as `null` while non-null values are delegated to `innerParser`.
 *
 * @param innerParser - Parser applied when the column value is not `null`.
 * @returns A `Parser<T | null>` accepting `null` or values valid under `innerParser`.
 */
export function nullable<T>(innerParser: Parser<T>): Parser<T | null> {
    return (value: unknown, path: string): T | null => {
        if (value === null) {
            return null;
        }
        return innerParser(value, path);
    };
}
