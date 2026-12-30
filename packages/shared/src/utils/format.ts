/**
 * Strips all inline/fenced backtick runs for plain-text Feishu headings and labels.
 */
export function stripPlainBackticks(text: string): string {
    return text.replace(/`+/g, '');
}

/**
 * Slices a UTF-16 string to at most `maxUnits` code units without leaving a dangling high surrogate.
 */
export function sliceUtf16Safe(text: string, maxUnits: number): string {
    if (maxUnits <= 0) {
        return '';
    }
    if (text.length <= maxUnits) {
        return text;
    }
    let end = maxUnits;
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
    }
    return text.slice(0, end);
}

/**
 * Formats an ISO timestamp string or `Date` in local system time (`YYYY-MM-DD HH:mm` by default).
 */
export function formatLocalTimestamp(
    value: string | Date | undefined,
    includeSeconds = false,
): string {
    if (value === undefined) {
        return '';
    }
    const raw = typeof value === 'string' ? value.trim() : '';
    const date = value instanceof Date ? value : new Date(raw);
    if (Number.isNaN(date.getTime())) {
        return raw ? raw.slice(0, includeSeconds ? 19 : 16).replace('T', ' ') : '';
    }
    const pad = (n: number): string => String(n).padStart(2, '0');
    const datePart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const timePart = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return includeSeconds
        ? `${datePart} ${timePart}:${pad(date.getSeconds())}`
        : `${datePart} ${timePart}`;
}
