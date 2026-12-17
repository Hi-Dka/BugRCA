import { logger } from '../../utils/logger';
import {
    type FallbackPermissionBehavior,
    type PermissionDecision,
    type PermissionOption,
    type PermissionOptionKind,
    type PermissionPolicyConfig,
    type PermissionRequestContext,
    type PermissionRequestHandler,
    type RequestPermissionRequest,
    type RequestPermissionResponse,
    type ToolKind,
} from '../types/PermissionTypes';

const log = logger.tag('PermissionPolicy');

const DEFAULT_READ_ONLY_KINDS: readonly ToolKind[] = ['read', 'search', 'think'];

/**
 * 按优先级从 Agent 提供的权限选项列表中查找指定类型的选项；若首选类型缺失则尝试兜底类型。
 *
 * @param options - Agent 本次请求提供的可选权限项列表。
 * @param preferred - 首选匹配的权限选项类型（`PermissionOptionKind`）。
 * @param fallback - 可选的兜底权限选项类型，在 `preferred` 未命中时使用。
 * @returns 命中的 `PermissionOption`，均未匹配时返回 `undefined`。
 */
function findOptionByKind(
    options: readonly PermissionOption[],
    preferred: PermissionOptionKind,
    fallback?: PermissionOptionKind,
): PermissionOption | undefined {
    const match = options.find((opt) => opt.kind === preferred);
    if (match) {
        return match;
    }
    return fallback ? options.find((opt) => opt.kind === fallback) : undefined;
}

/**
 * 从底层 ACP `session/request_permission` 请求体中提取工具调用详情，构建扁平化的权限请求上下文供回调消费。
 *
 * @param request - ACP 协议原始的权限请求对象。
 * @returns 提取整理后的 `PermissionRequestContext` 上下文对象。
 */
function buildPermissionContext(request: RequestPermissionRequest): PermissionRequestContext {
    const { toolCall } = request;
    const context: PermissionRequestContext = {
        sessionId: request.sessionId,
        toolCallId: toolCall.toolCallId,
        options: request.options,
        rawRequest: request,
    };

    if (toolCall.kind !== undefined && toolCall.kind !== null) {
        context.kind = toolCall.kind;
    }
    if (toolCall.name !== undefined && toolCall.name !== null) {
        context.name = toolCall.name;
    }
    if (toolCall.title !== undefined && toolCall.title !== null) {
        context.title = toolCall.title;
    }
    if (toolCall.status !== undefined) {
        context.status = toolCall.status;
    }
    if (toolCall.locations !== undefined) {
        context.locations = toolCall.locations;
    }
    if (toolCall.rawInput !== undefined) {
        context.rawInput = toolCall.rawInput;
    }

    return context;
}

/**
 * 构造“已选择指定权限选项”的 ACP 权限响应体。
 *
 * @param optionId - 被选中授权/拒绝选项的唯一 ID。
 * @returns `outcome` 为 `'selected'` 的 `RequestPermissionResponse`。
 */
function selectOptionResponse(optionId: string): RequestPermissionResponse {
    return {
        outcome: {
            outcome: 'selected',
            optionId,
        },
    };
}

/**
 * 构造“已取消权限请求”的 ACP 权限响应体（无参数）。
 *
 * @returns `outcome` 为 `'cancelled'` 的 `RequestPermissionResponse`。
 */
function cancelledResponse(): RequestPermissionResponse {
    return {
        outcome: {
            outcome: 'cancelled',
        },
    };
}

/**
 * 评估传入的 ACP `session/request_permission` 请求。
 * 采用“只读操作优先自动放行、其余操作默认拒绝（Fail-Closed）”的安全门控策略。
 */
export class PermissionPolicy {
    private readonly readOnlyKinds: ReadonlySet<ToolKind>;
    private readonly fallbackBehavior: FallbackPermissionBehavior;
    private readonly handler: PermissionRequestHandler | undefined;

    /**
     * 创建 `PermissionPolicy` 策略实例，配置只读放行白名单、兜底拒绝行为及自定义审批回调。
     *
     * @param config - 可选策略配置：包含 `readOnlyKinds`（只读工具类型，默认 `['read', 'search', 'think']`）与 `fallbackBehavior`（兜底方式，默认 `'reject_once'`）。
     * @param handler - 可选的自定义权限审批回调，在触发非只读工具调用时调用。
     */
    constructor(
        config?: PermissionPolicyConfig,
        handler?: PermissionRequestHandler,
    ) {
        this.readOnlyKinds = new Set(config?.readOnlyKinds ?? DEFAULT_READ_ONLY_KINDS);
        this.fallbackBehavior = config?.fallbackBehavior ?? 'reject_once';
        this.handler = handler;
    }

    /**
     * 判断给定工具类型是否属于当前策略允许自动放行的只读类型。
     *
     * @param kind - 待检查的工具类型（可能为 `null` 或 `undefined`）。
     * @returns 属于只读白名单返回 `true`，否则返回 `false`。
     */
    isReadOnlyKind(kind: ToolKind | null | undefined): boolean {
        return kind !== undefined && kind !== null && this.readOnlyKinds.has(kind);
    }

    /**
     * 评估一条工具权限请求并生成 ACP 协议响应：
     * 只读工具自动匹配允许选项放行；非只读工具交由自定义 `handler` 决策；
     * 若未注册 `handler`、回调抛出异常或缺失匹配选项，则按 Fail-Closed 策略执行兜底拒绝。
     *
     * @param request - Agent 发起的 `RequestPermissionRequest` 权限请求对象。
     * @returns 决策后返回给 Agent 的 `RequestPermissionResponse`。
     */
    async evaluate(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
        const kind = request.toolCall.kind;

        if (this.isReadOnlyKind(kind)) {
            const allowOption = findOptionByKind(request.options, 'allow_once', 'allow_always');
            if (allowOption) {
                log.debug(
                    `Auto-approved read-only tool call ${request.toolCall.toolCallId} (kind=${String(kind)}, optionId=${allowOption.optionId})`,
                );
                return selectOptionResponse(allowOption.optionId);
            }
            log.warn(
                `Read-only tool call ${request.toolCall.toolCallId} had no allow option; applying fail-closed fallback`,
            );
            return this.applyFallback(request.options);
        }

        if (!this.handler) {
            log.warn(
                `No permission handler registered for tool call ${request.toolCall.toolCallId} (kind=${String(kind ?? 'none')}, title=${String(request.toolCall.title ?? '')}); failing closed`,
            );
            return this.applyFallback(request.options);
        }

        const context = buildPermissionContext(request);
        try {
            const decision = await this.handler(context);
            return this.resolveDecision(decision, request.options);
        } catch (err) {
            log.error(
                `Permission handler threw for tool call ${request.toolCall.toolCallId}: ${String(err)}`,
            );
            return this.applyFallback(request.options);
        }
    }

    /**
     * 将自定义回调返回的 `PermissionDecision` 转换为标准的 `RequestPermissionResponse`。
     * 当请求选项中找不到对应类型的按钮时，按安全策略降级为兜底拒绝或取消。
     *
     * @param decision - 自定义审批回调返回的决策（快捷字符串或 `{ outcome: 'selected', optionId }`）。
     * @param options - 本次请求附带的可选权限项列表。
     * @returns 转换后的 ACP 权限响应。
     */
    private resolveDecision(
        decision: PermissionDecision,
        options: readonly PermissionOption[],
    ): RequestPermissionResponse {
        if (typeof decision === 'object' && decision !== null) {
            if (decision.outcome === 'selected' && decision.optionId.trim().length > 0) {
                return selectOptionResponse(decision.optionId);
            }
            return this.applyFallback(options);
        }

        switch (decision) {
            case 'allow_once': {
                const opt = findOptionByKind(options, 'allow_once', 'allow_always');
                return opt ? selectOptionResponse(opt.optionId) : this.applyFallback(options);
            }
            case 'allow_always': {
                const opt = findOptionByKind(options, 'allow_always', 'allow_once');
                return opt ? selectOptionResponse(opt.optionId) : this.applyFallback(options);
            }
            case 'reject_once': {
                const opt = findOptionByKind(options, 'reject_once', 'reject_always');
                return opt ? selectOptionResponse(opt.optionId) : cancelledResponse();
            }
            case 'reject_always': {
                const opt = findOptionByKind(options, 'reject_always', 'reject_once');
                return opt ? selectOptionResponse(opt.optionId) : cancelledResponse();
            }
            case 'cancel':
                return cancelledResponse();
        }
    }

    /**
     * 执行 Fail-Closed 兜底拒绝策略：按 `fallbackBehavior` 返回取消响应或查找拒绝选项。
     *
     * @param options - 本次请求附带的可选权限项列表。
     * @returns 兜底拒绝对应的 `RequestPermissionResponse`。
     */
    private applyFallback(options: readonly PermissionOption[]): RequestPermissionResponse {
        if (this.fallbackBehavior === 'cancel') {
            return cancelledResponse();
        }
        const rejectOption = findOptionByKind(options, 'reject_once', 'reject_always');
        return rejectOption ? selectOptionResponse(rejectOption.optionId) : cancelledResponse();
    }
}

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

const SED_PRINT_SCRIPT_REGEX = /^\d+(?:,(?:\d+|\$))?p$/;

function consumeSafeRedirection(
    trimmed: string,
    gtIndex: number,
    hasToken: boolean,
    currentToken: string,
    tokenQuoted: boolean,
): number | undefined {
    // Reject append redirections (`>>`).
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

function splitSafeShellChain(command: string): string[][] | undefined {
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
            if (ch === '`') {
                return undefined;
            }
            if (ch === '$' && next === '(') {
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
            ch === '}'
        ) {
            return undefined;
        }
        if (ch === '$' && next === '(') {
            return undefined;
        }

        if (ch === ';') {
            if (!pushSegment()) {
                return undefined;
            }
            continue;
        }

        if (ch === '|') {
            if (next === '|') {
                if (!pushSegment()) {
                    return undefined;
                }
                i += 1;
                continue;
            }
            if (!pushSegment()) {
                return undefined;
            }
            continue;
        }

        if (ch === '&') {
            if (next === '&') {
                if (!pushSegment()) {
                    return undefined;
                }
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

    if (escaped || quote !== undefined) {
        return undefined;
    }
    if (!pushSegment()) {
        return undefined;
    }

    return segments;
}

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
        return READONLY_GIT_SUBCOMMANDS.has(arg) && !args.slice(i + 1).some(
            (subArg) =>
                subArg === '--output' ||
                subArg.startsWith('--output=') ||
                subArg === '-o' ||
                subArg === '--ext-diff',
        );
    }
    return false;
}

function isAllowedSedCommand(args: readonly string[]): boolean {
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

function isAllowedAwkCommand(args: readonly string[]): boolean {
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
 * Checks whether a shell command string consists solely of read-only inspection commands
 * (such as `rg`, `grep`, `ls`, `find`, `head`, `tail`, `cat`, `sed -n '<range>p'`, or
 * read-only `git` subcommands) chained via `|`, `||`, `&&`, or `;`, with optional safe
 * `/dev/null` or `2>&1` redirections, and without file-writing redirections, subshells,
 * or command substitutions.
 */
export function isSafeReadOnlyCommand(command: string): boolean {
    const segments = splitSafeShellChain(command);
    if (!segments) {
        return false;
    }
    return segments.every((segment) => isAllowedSingleCommand(segment));
}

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
 * Checks whether `handler` was created by {@link createReadOnlyExecutePermissionHandler}
 * without a custom fallback handler (so higher-level orchestrators can compose interactive approval).
 */
export function isDefaultReadOnlyExecuteHandler(
    handler: PermissionRequestHandler | undefined,
): boolean {
    return handler !== undefined && DEFAULT_READONLY_EXECUTE_HANDLERS.has(handler);
}

/**
 * Builds a {@link PermissionRequestHandler} that approves safe read-only `execute` commands
 * (such as `rg`, `grep`, `ls`, `head`, `tail`, `cat`, `sed -n '<range>p'`) while delegating
 * non-whitelisted or non-execute requests to `fallback` (or rejecting with `'reject_once'` when omitted).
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
