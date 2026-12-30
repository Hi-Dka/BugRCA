import { logger } from '@bugrca/shared';
import {
    type PermissionRequestContext,
    type PermissionRequestHandler,
} from '../types/PermissionTypes';
import { splitSafeShellChain } from './shellChainTokenizer';
import { isAllowedAwkCommand, isAllowedSedCommand } from './textToolGuards';

const log = logger.tag('PermissionPolicy');

const UNCONDITIONAL_READONLY_COMMANDS = new Set([
    'grep',
    'egrep',
    'fgrep',
    'ls',
    'head',
    'tail',
    'cat',
    'nl',
    'wc',
    'uniq',
    'cut',
    'tr',
    'file',
    'stat',
    'pwd',
    'echo',
    'zcat',
    'bzcat',
    'xzcat',
    'zstdcat',
    'tree',
    'du',
    'basename',
    'dirname',
    'realpath',
    'which',
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
    'status',
    'log',
    'diff',
    'show',
    'blame',
    'rev-parse',
    'ls-files',
    'grep',
]);

const FIND_UNSAFE_FLAGS = new Set([
    '-exec',
    '-execdir',
    '-ok',
    '-okdir',
    '-delete',
    '-fprint',
    '-fprint0',
    '-fprintf',
    '-fls',
]);

/**
 * Checks whether a `git` invocation uses only an allowlisted read-only subcommand without output-writing or external-diff flags.
 *
 * @param args - Argument tokens following `git`.
 * @returns `true` if the git command is read-only and safe; otherwise `false`.
 */
function isAllowedGitCommand(args: readonly string[]): boolean {
    let i = 0;
    while (i < args.length) {
        const arg = args[i]!;
        if (arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff') {
            return false;
        }
        if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') {
            i += 2;
            continue;
        }
        if (arg.startsWith('-')) {
            i += 1;
            continue;
        }
        return (
            READONLY_GIT_SUBCOMMANDS.has(arg) &&
            !args
                .slice(i + 1)
                .some(
                    (subArg) =>
                        subArg === '--output' ||
                        subArg.startsWith('--output=') ||
                        subArg === '-o' ||
                        subArg === '--ext-diff',
                )
        );
    }
    return false;
}

/**
 * Checks whether a single tokenized shell command segment is in the read-only allowlist and free of dangerous flags.
 * Rejects path-qualified commands (containing `/`) and delegates `sed`, `awk`, and `git` to specialized validators.
 *
 * @param tokens - Tokenized command and argument list for one shell segment.
 * @returns `true` if the command segment is permitted as read-only; otherwise `false`.
 */
function isAllowedSingleCommand(tokens: readonly string[]): boolean {
    const cmd = tokens[0];
    if (!cmd || cmd.includes('/')) {
        return false;
    }
    const args = tokens.slice(1);

    if (UNCONDITIONAL_READONLY_COMMANDS.has(cmd)) {
        return true;
    }
    if (cmd === 'true') {
        return args.length === 0;
    }
    if (cmd === 'cd') {
        return args.length <= 1 && (args[0] === undefined || !args[0].startsWith('-'));
    }
    if (cmd === 'rg') {
        return !args.some(
            (arg) =>
                arg === '--pre' ||
                arg.startsWith('--pre=') ||
                arg === '--hostname-bin' ||
                arg.startsWith('--hostname-bin='),
        );
    }
    if (cmd === 'sort') {
        return !args.some(
            (arg) =>
                arg === '-o' ||
                arg.startsWith('-o') ||
                arg === '--output' ||
                arg.startsWith('--output=') ||
                arg === '--compress-program' ||
                arg.startsWith('--compress-program='),
        );
    }
    if (cmd === 'find') {
        return !args.some((arg) => FIND_UNSAFE_FLAGS.has(arg));
    }
    if (cmd === 'sed') {
        return isAllowedSedCommand(args);
    }
    if (cmd === 'awk') {
        return isAllowedAwkCommand(args);
    }
    if (cmd === 'git') {
        return isAllowedGitCommand(args);
    }

    return false;
}

/**
 * Validates that a shell command string consists solely of safe, read-only command segments with no unsafe shell operators or redirections.
 *
 * @param command - Raw shell command string to evaluate.
 * @returns `true` if every tokenized segment is an allowed read-only command; otherwise `false`.
 */
export function isSafeReadOnlyCommand(command: string): boolean {
    const segments = splitSafeShellChain(command);
    if (!segments) {
        return false;
    }
    return segments.every((segment) => isAllowedSingleCommand(segment));
}

/**
 * Extracts the executable command string from a `PermissionRequestContext`, checking `rawInput` (string or `command`/`cmd`/`input` fields) and falling back to `title`.
 *
 * @param context - Permission request context for an execute tool call.
 * @returns The trimmed command text, or `undefined` if no non-empty command string can be extracted.
 */
function extractCommandText(context: PermissionRequestContext): string | undefined {
    const raw = context.rawInput;
    if (typeof raw === 'string' && raw.trim().length > 0) {
        return raw.trim();
    }
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const record = raw as Record<string, unknown>;
        for (const key of ['command', 'cmd', 'input']) {
            const val = record[key];
            if (typeof val === 'string' && val.trim().length > 0) {
                return val.trim();
            }
        }
    }
    if (typeof context.title === 'string' && context.title.trim().length > 0) {
        return context.title.trim();
    }
    return undefined;
}

const DEFAULT_READONLY_EXECUTE_HANDLERS = new WeakSet<PermissionRequestHandler>();

/**
 * Checks whether `handler` is a default read-only execute permission handler created without a fallback.
 *
 * @param handler - Optional permission request handler to test.
 * @returns `true` if `handler` was created by `createReadOnlyExecutePermissionHandler()` with no fallback; otherwise `false`.
 */
export function isDefaultReadOnlyExecuteHandler(
    handler: PermissionRequestHandler | undefined,
): boolean {
    return handler !== undefined && DEFAULT_READONLY_EXECUTE_HANDLERS.has(handler);
}

/**
 * Creates a `PermissionRequestHandler` that auto-approves safe read-only `execute` commands and delegates all other requests to `fallback` or rejects them with `'reject_once'`.
 * Registers the handler in `DEFAULT_READONLY_EXECUTE_HANDLERS` when `fallback` is omitted.
 *
 * @param fallback - Optional fallback handler invoked for non-execute tool calls or non-whitelisted execute commands.
 * @returns A `PermissionRequestHandler` enforcing read-only execute command whitelisting.
 */
export function createReadOnlyExecutePermissionHandler(
    fallback?: PermissionRequestHandler,
): PermissionRequestHandler {
    const handler: PermissionRequestHandler = (context: PermissionRequestContext) => {
        if (context.kind !== 'execute') {
            if (fallback) {
                return fallback(context);
            }
            log.warn(
                `Denied non-readonly tool call ${context.toolCallId} (kind=${String(context.kind ?? 'none')}, title=${String(context.title ?? '')})`,
            );
            return 'reject_once';
        }

        const command = extractCommandText(context);
        if (!command || !isSafeReadOnlyCommand(command)) {
            if (fallback) {
                return fallback(context);
            }
            log.warn(
                `Denied unsafe or mutating execute command for ${context.toolCallId}: ${String(command ?? context.title ?? '(unknown)')}`,
            );
            return 'reject_once';
        }

        log.debug(`Approved read-only execute command for ${context.toolCallId}: ${command}`);
        return 'allow_once';
    };

    if (!fallback) {
        DEFAULT_READONLY_EXECUTE_HANDLERS.add(handler);
    }
    return handler;
}
