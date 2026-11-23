import {
    ParseError,
    assertPositiveInteger,
    parseNumber,
    parseString,
    type Parser,
} from '../../utils';

const SQLITE_DATE_REGEX =
    /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export const parseSqliteBoolean: Parser<boolean> = (value: unknown, path: string): boolean => {
    if (typeof value === 'boolean') {
        return value;
    }
    if (value === 0 || value === 1) {
        return value === 1;
    }
    throw new ParseError(path, 'boolean or 0/1', value);
};

export const parseSqliteInteger: Parser<number> = (value: unknown, path: string): number => {
    const num = parseNumber(value, path);
    if (!Number.isSafeInteger(num)) {
        throw new ParseError(path, 'safe integer', value);
    }
    return num;
};

export const parseSqlitePositiveInteger: Parser<number> = (value: unknown, path: string): number =>
    assertPositiveInteger(parseNumber(value, path), path);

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

export const parseBlob: Parser<Uint8Array> = (value: unknown, path: string): Uint8Array => {
    if (!(value instanceof Uint8Array)) {
        throw new ParseError(path, 'Uint8Array', value);
    }
    return value;
};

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

export function nullable<T>(innerParser: Parser<T>): Parser<T | null> {
    return (value: unknown, path: string): T | null => {
        if (value === null) {
            return null;
        }
        return innerParser(value, path);
    };
}
