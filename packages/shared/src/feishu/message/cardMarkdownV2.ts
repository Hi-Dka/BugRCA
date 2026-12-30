const FENCE_LINE_REGEX = /^\s*```/;
const ATX_HEADING_LINE_REGEX = /^(#{1,4})[ \t]+(.+?)\s*$/;
const TABLE_SEPARATOR_REGEX = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/;
const HORIZONTAL_RULE_REGEX = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

/**
 * Splits a pipe-delimited Markdown table row into trimmed cell strings.
 * Strips a single leading and trailing pipe before splitting on `|`.
 *
 * @param line - Raw Markdown table row line.
 * @returns An array of trimmed cell values in column order.
 */
function splitTableCells(line: string): string[] {
    let trimmed = line.trim();
    if (trimmed.startsWith('|')) {
        trimmed = trimmed.slice(1);
    }
    if (trimmed.endsWith('|')) {
        trimmed = trimmed.slice(0, -1);
    }
    return trimmed.split('|').map((cell) => cell.trim());
}

/**
 * Converts a parsed GFM table's header and body rows into Markdown bullet lines for Feishu Card 2.0 rendering.
 * Skips rows where every cell is empty, formats two-column tables as `- **Label：** Value`, and joins wider rows with ` | `.
 *
 * @param headers - Column header labels extracted from the table's header row.
 * @param rows - Table body rows, each containing raw cell strings.
 * @returns An array of formatted Markdown bullet strings.
 */
function convertTableBlockToBullets(headers: readonly string[], rows: readonly string[][]): string[] {
    const out: string[] = [];
    for (const row of rows) {
        const cells = row.map((cell) => cell.trim());
        const nonEmptyCount = cells.filter((cell) => cell.length > 0).length;
        if (nonEmptyCount === 0) {
            continue;
        }
        if (cells.length === 2 && headers.length >= 2) {
            const label = cells[0] || headers[0] || '项';
            const value = cells[1] ?? '';
            out.push(value ? `- **${label}：** ${value}` : `- **${label}**`);
            continue;
        }
        const segments: string[] = [];
        const len = Math.max(headers.length, cells.length);
        for (let col = 0; col < len; col++) {
            const val = cells[col] ?? '';
            if (!val) {
                continue;
            }
            const header = headers[col] ?? '';
            if (col === 0) {
                segments.push(`**${val}**`);
            } else if (header) {
                segments.push(`**${header}：** ${val}`);
            } else {
                segments.push(val);
            }
        }
        if (segments.length > 0) {
            out.push(`- ${segments.join(' | ')}`);
        }
    }
    return out;
}

/**
 * Preserves paired inline code spans while removing unpaired backticks and normalizing
 * single-line triple-backtick spans (` ```foo``` `) to single backticks.
 */
export function sanitizeUnpairedInlineBackticks(line: string): string {
    if (!line.includes('`')) {
        return line;
    }

    let out = '';
    let i = 0;
    while (i < line.length) {
        if (line[i] !== '`') {
            out += line[i]!;
            i += 1;
            continue;
        }

        let openEnd = i;
        while (openEnd < line.length && line[openEnd] === '`') {
            openEnd += 1;
        }
        const runLen = openEnd - i;

        let closeStart = -1;
        let scan = openEnd;
        while (scan < line.length) {
            if (line[scan] !== '`') {
                scan += 1;
                continue;
            }
            let runEnd = scan;
            while (runEnd < line.length && line[runEnd] === '`') {
                runEnd += 1;
            }
            if (runEnd - scan === runLen) {
                closeStart = scan;
                break;
            }
            scan = runEnd;
        }

        if (closeStart === -1) {
            i = openEnd;
            continue;
        }

        const inner = line.slice(openEnd, closeStart);
        if (runLen >= 3 && !inner.includes('`')) {
            out += `\`${inner}\``;
        } else {
            out += line.slice(i, closeStart + runLen);
        }
        i = closeStart + runLen;
    }

    return out;
}

/**
 * Counts the number of lines in `text` that start with a triple-backtick code fence delimiter.
 *
 * @param text - Markdown text to inspect line by line.
 * @returns The total number of code fence delimiter lines found.
 */
export function countCodeFenceDelimiters(text: string): number {
    let count = 0;
    for (const line of text.split('\n')) {
        if (FENCE_LINE_REGEX.test(line)) {
            count += 1;
        }
    }
    return count;
}

/**
 * Removes inline backtick wrappers and any remaining stray backticks from a heading or inline text snippet.
 *
 * @param text - Input text that may contain inline backtick code spans or stray backticks.
 * @returns The text with backtick delimiters stripped while preserving inner span contents.
 */
function stripInlineBackticks(text: string): string {
    return text
        .replace(
            /```([^\n]+?)```|``([^\n]+?)``|`([^`\n]+?)`/g,
            (_match, triple?: string, double?: string, single?: string) =>
                triple ?? double ?? single ?? '',
        )
        .replace(/`+/g, '');
}

/**
 * Adapts Markdown for Feishu Card JSON 2.0 `markdown` components: keeps headings and fenced code,
 * converts GFM tables to bullet lists, and strips horizontal rules and unpaired inline backticks.
 */
export function formatMarkdownForFeishuCardV2(markdown: string): string {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const out: string[] = [];
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;

        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            if (inFence && out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            out.push(line.trim());
            if (!inFence && out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            continue;
        }

        if (inFence) {
            out.push(line.trimEnd());
            continue;
        }

        if (
            line.includes('|') &&
            i + 1 < lines.length &&
            TABLE_SEPARATOR_REGEX.test(lines[i + 1]!.trim())
        ) {
            const headers = splitTableCells(line);
            const tableRows: string[][] = [];
            let rowIdx = i + 2;
            while (rowIdx < lines.length) {
                const candidate = lines[rowIdx]!.trim();
                if (!candidate || !candidate.includes('|')) {
                    break;
                }
                tableRows.push(splitTableCells(candidate));
                rowIdx += 1;
            }
            const bullets = convertTableBlockToBullets(headers, tableRows);
            if (bullets.length > 0) {
                out.push(...bullets.map(sanitizeUnpairedInlineBackticks));
                i = rowIdx - 1;
                continue;
            }
        }

        const trimmed = line.trim();
        if (HORIZONTAL_RULE_REGEX.test(trimmed)) {
            if (out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            continue;
        }

        const headingMatch = ATX_HEADING_LINE_REGEX.exec(trimmed);
        if (headingMatch && headingMatch[1] && headingMatch[2]) {
            const level = headingMatch[1].length;
            const title = stripInlineBackticks(headingMatch[2].replace(/#+$/, '').trim());
            if (out.length > 0 && out[out.length - 1] !== '') {
                out.push('');
            }
            const cappedLevel = Math.min(level, 3);
            out.push(`${'#'.repeat(cappedLevel)} ${title}`);
            continue;
        }

        out.push(sanitizeUnpairedInlineBackticks(line));
    }

    if (inFence) {
        out.push('```');
    }

    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
