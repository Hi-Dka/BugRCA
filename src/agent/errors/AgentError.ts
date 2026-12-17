import { RequestError } from '@agentclientprotocol/sdk';
import { isRecord } from '../../utils';

export type AgentErrorKind =
    | 'validation'
    | 'spawn'
    | 'timeout'
    | 'process_exit'
    | 'protocol'
    | 'capability'
    | 'state'
    | 'unknown';

export interface AgentErrorOptions {
    kind?: AgentErrorKind | undefined;
    code?: string | number | undefined;
    data?: unknown;
    rawError?: unknown;
}

const SPAWN_ERRNO_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR']);

/**
 * 从普通错误属性记录中提取 `code` 字段（仅接受非空字符串或有限数字，例如系统错误码 `ENOENT` 或 JSON-RPC 错误码）。
 *
 * @param err - 已确认是键值记录对象的错误载荷。
 * @returns 提取出的错误码（字符串或数字），无有效错误码时返回 `undefined`。
 */
function extractErrorCode(err: Record<string, unknown>): string | number | undefined {
    const rawCode = err['code'];
    if (typeof rawCode === 'string' && rawCode.length > 0) {
        return rawCode;
    }
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
        return rawCode;
    }
    return undefined;
}

/**
 * 为错误描述拼接上下文前缀；若原消息已以该前缀开头则直接返回，避免重复拼接。
 *
 * @param prefix - 可选的上下文前缀文本。
 * @param message - 原始错误消息。
 * @returns 格式化后的完整诊断消息。
 */
function buildDiagnosticMessage(prefix: string | undefined, message: string): string {
    if (!prefix) {
        return message;
    }
    return message.startsWith(prefix) ? message : `${prefix}: ${message}`;
}

/**
 * ACP Agent 模块的标准化异常类，统一封装配置校验、子进程启停、能力缺失、状态非法、超时及 JSON-RPC 协议失败等错误。
 */
export class AgentError extends Error {
    public readonly kind: AgentErrorKind;
    public readonly code: string | number | undefined;
    public readonly data: unknown;
    public readonly rawError: unknown;

    /**
     * 构造 `AgentError` 实例并记录错误分类、错误码、附加数据及原始异常 `cause`。
     *
     * @param message - 可读的错误描述信息。
     * @param options - 可选错误元数据：包含错误分类 `kind`（默认 `'unknown'`）、错误码 `code`、附加详情 `data` 和原始错误 `rawError`。
     */
    constructor(message: string, options: AgentErrorOptions = {}) {
        super(message, options.rawError !== undefined ? { cause: options.rawError } : undefined);
        this.name = 'AgentError';
        this.kind = options.kind ?? 'unknown';
        this.code = options.code;
        this.data = options.data;
        this.rawError = options.rawError;
    }

    /**
     * 创建参数或配置校验失败的 `AgentError`（`kind: 'validation'`，`code: 'VALIDATION_ERROR'`）。
     *
     * @param message - 校验失败原因说明。
     * @returns 对应的 `AgentError` 实例。
     */
    static validation(message: string): AgentError {
        return new AgentError(message, { kind: 'validation', code: 'VALIDATION_ERROR' });
    }

    /**
     * 创建 Agent 不支持指定协议能力的 `AgentError`（`kind: 'capability'`，`code: 'UNSUPPORTED_CAPABILITY'`）。
     *
     * @param message - 能力缺失说明。
     * @returns 对应的 `AgentError` 实例。
     */
    static capability(message: string): AgentError {
        return new AgentError(message, { kind: 'capability', code: 'UNSUPPORTED_CAPABILITY' });
    }

    /**
     * 创建客户端或会话处于非法状态时的 `AgentError`（`kind: 'state'`，`code: 'INVALID_STATE'`）。
     *
     * @param message - 非法状态说明。
     * @returns 对应的 `AgentError` 实例。
     */
    static state(message: string): AgentError {
        return new AgentError(message, { kind: 'state', code: 'INVALID_STATE' });
    }

    /**
     * 创建操作超时的 `AgentError`（`kind: 'timeout'`，`code: 'TIMEOUT'`）。
     *
     * @param operation - 超时的操作或请求方法名。
     * @param timeoutMs - 超时阈值（毫秒）。
     * @returns 对应的 `AgentError` 实例。
     */
    static timeout(operation: string, timeoutMs: number): AgentError {
        return new AgentError(`${operation} timed out after ${timeoutMs}ms`, {
            kind: 'timeout',
            code: 'TIMEOUT',
        });
    }

    /**
     * 根据子进程意外退出的退出码、终止信号与尾部 stderr 输出，构造 `process_exit` 类型的 `AgentError`。
     *
     * @param command - 退出的可执行命令名称。
     * @param code - 进程退出码（若因信号退出则可能为 `null`）。
     * @param signal - 终止进程的系统信号（正常按退出码退出时为 `null`）。
     * @param stderrTail - 可选的子进程标准错误输出尾部文本，用于辅助诊断退出原因。
     * @returns 对应的 `AgentError` 实例。
     */
    static processExit(
        command: string,
        code: number | null,
        signal: NodeJS.Signals | null,
        stderrTail?: string,
    ): AgentError {
        const exitDetail =
            signal !== null
                ? `signal ${signal}`
                : `exit code ${code !== null ? String(code) : 'unknown'}`;
        const suffix = stderrTail && stderrTail.trim().length > 0 ? ` (${stderrTail.trim()})` : '';
        return new AgentError(`Agent process '${command}' exited unexpectedly with ${exitDetail}${suffix}`, {
            kind: 'process_exit',
            code: code ?? signal ?? 'PROCESS_EXIT',
            data: { command, exitCode: code, signal, ...(stderrTail ? { stderr: stderrTail } : {}) },
        });
    }

    /**
     * 将任意未知异常（`AgentError`、ACP `RequestError`、原生 `Error`、键值对象或其他值）归一化为 `AgentError`，
     * 并根据错误码自动推断 `spawn` 或 `protocol` 等错误分类。
     *
     * @param err - 捕获到的原始错误值。
     * @param context - 可选转换上下文：包含显式指定的错误分类 `kind` 和错误消息前缀 `prefix`。
     * @returns 归一化后的 `AgentError` 实例。
     */
    static fromError(
        err: unknown,
        context: { kind?: AgentErrorKind | undefined; prefix?: string | undefined } = {},
    ): AgentError {
        if (err instanceof AgentError) {
            return err;
        }

        if (err instanceof RequestError) {
            return new AgentError(buildDiagnosticMessage(context.prefix, err.message), {
                kind: context.kind ?? 'protocol',
                code: err.code,
                data: err.data,
                rawError: err,
            });
        }

        if (err instanceof Error) {
            const record = err as unknown as Record<string, unknown>;
            const code = extractErrorCode(record);
            const inferredKind =
                context.kind ??
                (typeof code === 'string' && SPAWN_ERRNO_CODES.has(code) ? 'spawn' : 'unknown');

            return new AgentError(buildDiagnosticMessage(context.prefix, err.message), {
                kind: inferredKind,
                code,
                data: record['data'],
                rawError: err,
            });
        }

        if (isRecord(err)) {
            const code = extractErrorCode(err);
            const rawMessage = err['message'];
            const message =
                typeof rawMessage === 'string' && rawMessage.length > 0
                    ? rawMessage
                    : 'Unknown ACP agent error';
            return new AgentError(buildDiagnosticMessage(context.prefix, message), {
                kind: context.kind ?? (typeof code === 'number' ? 'protocol' : 'unknown'),
                code,
                data: err['data'],
                rawError: err,
            });
        }

        return new AgentError(buildDiagnosticMessage(context.prefix, String(err)), {
            kind: context.kind ?? 'unknown',
            rawError: err,
        });
    }
}
