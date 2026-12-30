const SED_PRINT_SCRIPT_REGEX = /^\d+(?:,(?:\d+|\$))?p$/;

const AWK_REGEX_PREFIX_CHARS = new Set([
    '',
    '(',
    '{',
    ';',
    ',',
    '~',
    '!',
    '=',
    '&',
    '|',
    '?',
    ':',
    '[',
]);

/**
 * Checks whether a `sed` invocation is restricted to quiet line-range printing (`-n`/`--quiet`/`--silent` with numeric `p` print scripts) without in-place editing or script files.
 *
 * @param args - Argument tokens following `sed`.
 * @returns `true` if the `sed` command is a safe read-only print invocation; otherwise `false`.
 */
export function isAllowedSedCommand(args: readonly string[]): boolean {
    let hasQuietFlag = false;
    let hasPrintScript = false;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === '-i' || arg.startsWith('-i') || arg.startsWith('--in-place')) {
            return false;
        }
        if (arg === '-f' || arg.startsWith('--file')) {
            return false;
        }
        if (arg === '-n' || arg === '--quiet' || arg === '--silent') {
            hasQuietFlag = true;
            continue;
        }
        if (arg === '-e') {
            const script = args[i + 1];
            if (!script || !SED_PRINT_SCRIPT_REGEX.test(script)) {
                return false;
            }
            hasPrintScript = true;
            i += 1;
            continue;
        }
        if (arg.startsWith('-')) {
            return false;
        }
        if (!hasPrintScript && SED_PRINT_SCRIPT_REGEX.test(arg)) {
            hasPrintScript = true;
            continue;
        }
    }

    return hasQuietFlag && hasPrintScript;
}

/**
 * Scans an `awk` script to ensure it contains no command execution (`system(...)`), external input (`getline`), pipelines (`|`), or output file redirections (`>`, `>>`) in print statements.
 *
 * @param script - Raw `awk` program source string.
 * @returns `true` if the script is free of unsafe constructs and has balanced strings and regex literals; otherwise `false`.
 */
function isSafeAwkScript(script: string): boolean {
    let inPrintStatement = false;
    let prevSigChar = '';

    for (let i = 0; i < script.length; i++) {
        const ch = script[i]!;
        if (/\s/.test(ch)) {
            continue;
        }

        if (ch === '"') {
            i += 1;
            let closed = false;
            while (i < script.length) {
                const c = script[i]!;
                if (c === '\\') {
                    i += 2;
                    continue;
                }
                if (c === '"') {
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) {
                return false;
            }
            prevSigChar = '"';
            continue;
        }

        if (ch === '/' && AWK_REGEX_PREFIX_CHARS.has(prevSigChar)) {
            i += 1;
            let closed = false;
            while (i < script.length) {
                const c = script[i]!;
                if (c === '\\') {
                    i += 2;
                    continue;
                }
                if (c === '/') {
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed) {
                return false;
            }
            prevSigChar = '/';
            continue;
        }

        if (/[A-Za-z_]/.test(ch)) {
            let end = i + 1;
            while (end < script.length && /[A-Za-z0-9_]/.test(script[end]!)) {
                end += 1;
            }
            const ident = script.slice(i, end);
            if (ident === 'getline') {
                return false;
            }
            if (ident === 'system') {
                let lookahead = end;
                while (lookahead < script.length && /\s/.test(script[lookahead]!)) {
                    lookahead += 1;
                }
                if (script[lookahead] === '(') {
                    return false;
                }
            }
            if (ident === 'print' || ident === 'printf') {
                inPrintStatement = true;
            }
            prevSigChar = script[end - 1]!;
            i = end - 1;
            continue;
        }

        if (ch === ';' || ch === '{' || ch === '}') {
            inPrintStatement = false;
            prevSigChar = ch;
            continue;
        }

        const next = script[i + 1];
        if (ch === '>') {
            if (next === '>') {
                return false;
            }
            if (next === '=') {
                prevSigChar = '=';
                i += 1;
                continue;
            }
            if (inPrintStatement) {
                return false;
            }
            prevSigChar = '>';
            continue;
        }

        if (ch === '|') {
            if (next === '|') {
                prevSigChar = '|';
                i += 1;
                continue;
            }
            return false;
        }

        prevSigChar = ch;
    }

    return true;
}

/**
 * Checks whether an `awk` invocation uses only safe options (`-F`, `-v`, `--field-separator=`, `--assign=`, `--`) and a single safe inline `awk` script.
 *
 * @param args - Argument tokens following `awk`.
 * @returns `true` if a safe inline script is present and all options are permitted; otherwise `false`.
 */
export function isAllowedAwkCommand(args: readonly string[]): boolean {
    let sawEndOfOptions = false;
    let sawScript = false;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (!sawEndOfOptions && !sawScript) {
            if (arg === '--') {
                sawEndOfOptions = true;
                continue;
            }
            if (arg === '-F' || arg === '-v') {
                if (args[i + 1] === undefined) {
                    return false;
                }
                i += 1;
                continue;
            }
            if (
                (arg.startsWith('-F') && arg.length > 2) ||
                (arg.startsWith('-v') && arg.length > 2) ||
                arg.startsWith('--field-separator=') ||
                arg.startsWith('--assign=')
            ) {
                continue;
            }
            if (arg.startsWith('-') && arg !== '-') {
                return false;
            }
            if (!isSafeAwkScript(arg)) {
                return false;
            }
            sawScript = true;
            continue;
        }

        if (!sawScript) {
            if (!isSafeAwkScript(arg)) {
                return false;
            }
            sawScript = true;
            continue;
        }

        if (arg.startsWith('-') && arg !== '-') {
            return false;
        }
    }

    return sawScript;
}
