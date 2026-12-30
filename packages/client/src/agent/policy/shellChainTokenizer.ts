/**
 * Validates and consumes a safe shell output redirection at `gtIndex`, allowing only `2>&1` or redirections to `/dev/null` (`>`, `1>`, `2>`, `&>`).
 * Rejects append (`>>`), quoted fd prefixes, and redirections to any other target.
 *
 * @param trimmed - Full trimmed command line string being tokenized.
 * @param gtIndex - Index of the `>` character in `trimmed`.
 * @param hasToken - Whether a token immediately precedes `>` without separating whitespace.
 * @param currentToken - Accumulated token text immediately preceding `>`.
 * @param tokenQuoted - Whether `currentToken` contained quotes or escapes.
 * @returns The index immediately after the consumed redirection, or `undefined` if the redirection is unsafe.
 */
function consumeSafeRedirection(
    trimmed: string,
    gtIndex: number,
    hasToken: boolean,
    currentToken: string,
    tokenQuoted: boolean,
): number | undefined {
    if (trimmed[gtIndex + 1] === '>') {
        return undefined;
    }

    const isValidFdPrefix =
        !hasToken ||
        (!tokenQuoted &&
            (currentToken === '1' || currentToken === '2' || currentToken === '&'));
    if (!isValidFdPrefix) {
        return undefined;
    }

    let cursor = gtIndex + 1;
    if (!tokenQuoted && currentToken === '2' && trimmed.startsWith('&1', cursor)) {
        const after = trimmed[cursor + 2];
        if (after === undefined || /[\s;|&]/.test(after)) {
            return cursor + 2;
        }
        return undefined;
    }

    while (cursor < trimmed.length && (trimmed[cursor] === ' ' || trimmed[cursor] === '\t')) {
        cursor += 1;
    }

    if (!trimmed.startsWith('/dev/null', cursor)) {
        return undefined;
    }
    const endCursor = cursor + '/dev/null'.length;
    const after = trimmed[endCursor];
    if (after === undefined || /[\s;|&]/.test(after)) {
        return endCursor;
    }
    return undefined;
}

/**
 * Splits a single-line shell pipeline/chain into tokenized segments while rejecting
 * command substitution, subshells, backgrounding, and unsafe file redirections.
 */
export function splitSafeShellChain(command: string): string[][] | undefined {
    const trimmed = command.trim();
    if (trimmed.length === 0 || /[\r\n\0]/.test(trimmed)) {
        return undefined;
    }

    const segments: string[][] = [];
    let currentTokens: string[] = [];
    let currentToken = '';
    let hasToken = false;
    let tokenQuoted = false;
    let quote: "'" | '"' | undefined;
    let escaped = false;

    const pushToken = (): void => {
        if (hasToken) {
            currentTokens.push(currentToken);
            currentToken = '';
            hasToken = false;
            tokenQuoted = false;
        }
    };

    const pushSegment = (): boolean => {
        pushToken();
        if (currentTokens.length === 0) {
            return false;
        }
        segments.push(currentTokens);
        currentTokens = [];
        return true;
    };

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i]!;
        const next = trimmed[i + 1];

        if (escaped) {
            currentToken += ch;
            hasToken = true;
            escaped = false;
            continue;
        }

        if (quote === "'") {
            if (ch === "'") {
                quote = undefined;
            } else {
                currentToken += ch;
            }
            hasToken = true;
            tokenQuoted = true;
            continue;
        }

        if (quote === '"') {
            if (ch === '\\') {
                escaped = true;
                hasToken = true;
                tokenQuoted = true;
                continue;
            }
            if (ch === '`' || (ch === '$' && next === '(')) {
                return undefined;
            }
            if (ch === '"') {
                quote = undefined;
            } else {
                currentToken += ch;
            }
            hasToken = true;
            tokenQuoted = true;
            continue;
        }

        if (ch === '\\') {
            escaped = true;
            hasToken = true;
            tokenQuoted = true;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
            tokenQuoted = true;
            continue;
        }

        if (ch === '>') {
            const nextCursor = consumeSafeRedirection(
                trimmed,
                i,
                hasToken,
                currentToken,
                tokenQuoted,
            );
            if (nextCursor === undefined) {
                return undefined;
            }
            currentToken = '';
            hasToken = false;
            tokenQuoted = false;
            i = nextCursor - 1;
            continue;
        }

        if (
            ch === '`' ||
            ch === '<' ||
            ch === '(' ||
            ch === ')' ||
            ch === '{' ||
            ch === '}' ||
            (ch === '$' && next === '(')
        ) {
            return undefined;
        }

        if (ch === ';') {
            if (!pushSegment()) return undefined;
            continue;
        }

        if (ch === '|') {
            if (!pushSegment()) return undefined;
            if (next === '|') i += 1;
            continue;
        }

        if (ch === '&') {
            if (next === '&') {
                if (!pushSegment()) return undefined;
                i += 1;
                continue;
            }
            return undefined;
        }

        if (/\s/.test(ch)) {
            pushToken();
            continue;
        }

        currentToken += ch;
        hasToken = true;
    }

    if (escaped || quote !== undefined || !pushSegment()) {
        return undefined;
    }

    return segments;
}
