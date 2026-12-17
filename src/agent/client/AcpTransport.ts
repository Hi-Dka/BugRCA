import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
    type AgentApp,
    type AgentNotificationMethod,
    type AgentNotificationParamsByMethod,
    type AgentRequestMethod,
    type AgentRequestParamsByMethod,
    type AgentRequestResponsesByMethod,
    type ClientConnection,
    type InitializeResponse,
    type SessionNotification,
    type Stream,
    client,
    methods,
    ndJsonStream,
    PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import { logger } from '../../utils/logger';
import { AgentError } from '../errors/AgentError';
import { type PermissionPolicy } from '../policy/PermissionPolicy';
import { type ResolvedAgentConfig } from '../types/AgentConfig';

const log = logger.tag('AcpTransport');

const MAX_STDERR_CHARS = 4096;
const GRACEFUL_EXIT_TIMEOUT_MS = 2000;

export type AcpTransportTarget = Stream | AgentApp;

export type SessionNotificationListener = (notification: SessionNotification) => void;

export interface AcpRequestOptions {
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
}

/**
 * 管理 Agent 子进程的 stdio 管道（或可注入的测试目标流）、`@agentclientprotocol/sdk` 的 `ClientConnection` 连接、
 * `initialize` 初始化握手以及双向消息与权限请求路由。
 */
export class AcpTransport {
    private child: ChildProcessWithoutNullStreams | undefined;
    private connection: ClientConnection | undefined;
    private initializeInfo: InitializeResponse | undefined;
    private terminalError: AgentError | undefined;
    private stderrBuffer = '';
    private closing = false;
    private readonly sessionListeners = new Map<string, SessionNotificationListener>();

    /**
     * 创建 `AcpTransport` 传输层实例。
     *
     * @param config - 已校验并补全默认值的 `ResolvedAgentConfig` 配置对象。
     * @param permissionPolicy - 用于评估并响应 Agent 发起的 `session/request_permission` 请求的权限策略。
     * @param customTarget - 可选的自定义传输目标（`Stream` 或 `AgentApp`）；传入后将直接连接，不再启动子进程。
     */
    constructor(
        private readonly config: ResolvedAgentConfig,
        private readonly permissionPolicy: PermissionPolicy,
        private readonly customTarget?: AcpTransportTarget,
    ) {}

    /**
     * 判断当前 ACP 传输连接是否处于健康可用状态（连接存在、未中止、已完成初始化且未发生致命错误）（无参数）。
     *
     * @returns 连接可用返回 `true`，否则返回 `false`。
     */
    get isConnected(): boolean {
        return (
            this.connection !== undefined &&
            !this.connection.signal.aborted &&
            this.initializeInfo !== undefined &&
            this.terminalError === undefined
        );
    }

    /**
     * 获取已完成握手保存的初始化响应信息（无参数）。
     *
     * @returns 已连接时返回 `InitializeResponse`，未完成握手或已关闭时返回 `undefined`。
     */
    getInitializeInfo(): InitializeResponse | undefined {
        return this.initializeInfo;
    }

    /**
     * 为指定会话 ID 注册 `session/update` 增量推送监听器。
     *
     * @param sessionId - 要监听的会话唯一标识。
     * @param listener - 收到该会话通知时调用的处理函数。
     * @returns 取消监听的清理函数（仅当映射中仍为当前 `listener` 时执行移除）。
     */
    registerSessionListener(sessionId: string, listener: SessionNotificationListener): () => void {
        this.sessionListeners.set(sessionId, listener);
        return () => {
            if (this.sessionListeners.get(sessionId) === listener) {
                this.sessionListeners.delete(sessionId);
            }
        };
    }

    /**
     * 建立 ACP 连接并完成 `initialize` 协议握手（无参数）。
     * 会拉起子进程（或使用 `customTarget`）、挂载权限审批与会话更新回调；若握手失败会自动清理连接并抛出标准化 `AgentError`。
     *
     * @returns 握手成功后返回的 `InitializeResponse`。
     */
    async connect(): Promise<InitializeResponse> {
        if (this.isConnected && this.initializeInfo) {
            return this.initializeInfo;
        }

        this.closing = false;
        this.terminalError = undefined;
        this.stderrBuffer = '';

        const target = this.customTarget ?? this.spawnAgentStream();
        const app = client({ name: this.config.clientInfo.name })
            .onRequest(methods.client.session.requestPermission, async ({ params }) => {
                return this.permissionPolicy.evaluate(params);
            })
            .onNotification(methods.client.session.update, ({ params }) => {
                const listener = this.sessionListeners.get(params.sessionId);
                if (listener) {
                    listener(params);
                }
            });

        try {
            this.connection =
                'readable' in target ? app.connect(target) : app.connect(target);
        } catch (err) {
            await this.cleanupProcess();
            throw AgentError.fromError(err, { prefix: 'Failed to connect ACP transport' });
        }

        void this.connection.closed.then(
            () => {
                if (!this.closing && this.terminalError === undefined && this.child) {
                    log.debug('ACP connection closed');
                }
            },
            (err: unknown) => {
                if (!this.closing && this.terminalError === undefined) {
                    this.terminalError = AgentError.fromError(err, {
                        prefix: 'ACP connection failed',
                    });
                }
            },
        );

        try {
            const initRes = await this.request(methods.agent.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                clientInfo: this.config.clientInfo,
                clientCapabilities: {},
            });
            this.initializeInfo = initRes;
            log.info(
                `ACP initialized (${this.config.provider}): ${initRes.agentInfo?.name ?? 'unknown'} ${initRes.agentInfo?.version ?? ''} (protocol v${initRes.protocolVersion})`,
            );
            return initRes;
        } catch (err) {
            const normalized = await this.normalizeFailure(err, 'ACP initialize failed');
            await this.close();
            throw normalized;
        }
    }

    /**
     * 向 Agent 发送需要等待响应的 ACP 请求，内置超时定时器与外部 `AbortSignal` 取消控制。
     *
     * @param method - ACP 请求方法名（受限于 `AgentRequestMethod`）。
     * @param params - 与 `method` 匹配的请求参数载荷。
     * @param options - 可选请求控制项：包含单次超时 `timeoutMs`（默认沿用全局配置）与取消信号 `signal`。
     * @returns 对应 ACP 请求方法返回的结果对象。
     */
    async request<Method extends AgentRequestMethod>(
        method: Method,
        params: AgentRequestParamsByMethod[Method],
        options?: AcpRequestOptions,
    ): Promise<AgentRequestResponsesByMethod[Method]> {
        if (!this.connection) {
            throw AgentError.state('ACP transport is not connected');
        }
        if (this.terminalError) {
            throw this.terminalError;
        }

        const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
        const controller = new AbortController();
        let timedOut = false;

        const onExternalAbort = (): void => {
            controller.abort(options?.signal?.reason);
        };

        if (options?.signal) {
            if (options.signal.aborted) {
                throw AgentError.state(`ACP request '${method}' aborted before sending`);
            }
            options.signal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort(AgentError.timeout(method, timeoutMs));
        }, timeoutMs);
        timer.unref?.();

        try {
            return await this.connection.agent.request(method, params, {
                cancellationSignal: controller.signal,
                stopWaitingOnCancel: true,
            });
        } catch (err) {
            if (timedOut) {
                throw AgentError.timeout(method, timeoutMs);
            }
            if (options?.signal?.aborted) {
                throw AgentError.state(`ACP request '${method}' was aborted`);
            }
            throw await this.normalizeFailure(err, `ACP request '${method}' failed`);
        } finally {
            clearTimeout(timer);
            options?.signal?.removeEventListener('abort', onExternalAbort);
        }
    }

    /**
     * 向 Agent 发送无需响应的单向 ACP 通知，并在出错时抛出标准化 `AgentError`。
     *
     * @param method - ACP 通知方法名（受限于 `AgentNotificationMethod`）。
     * @param params - 与 `method` 匹配的通知参数载荷。
     */
    async notify<Method extends AgentNotificationMethod>(
        method: Method,
        params: AgentNotificationParamsByMethod[Method],
    ): Promise<void> {
        if (!this.connection) {
            throw AgentError.state('ACP transport is not connected');
        }
        if (this.terminalError) {
            throw this.terminalError;
        }
        try {
            await this.connection.agent.notify(method, params);
        } catch (err) {
            throw await this.normalizeFailure(err, `ACP notification '${method}' failed`);
        }
    }

    /**
     * 幂等关闭 ACP 连接，清空全部会话监听器并终止关联的 Agent 子进程（无参数）。
     */
    async close(): Promise<void> {
        if (this.closing) {
            return;
        }
        this.closing = true;
        this.sessionListeners.clear();

        if (this.connection) {
            try {
                this.connection.close();
            } catch (err) {
                log.debug(`Error closing ACP connection: ${String(err)}`);
            }
            this.connection = undefined;
        }

        this.initializeInfo = undefined;
        await this.cleanupProcess();
    }

    /**
     * 按配置启动 Agent CLI 子进程，监听 `stderr`/`error`/`exit` 事件，并将 stdio 包装为 NDJSON 通信流（无参数）。
     *
     * @returns 供 `@agentclientprotocol/sdk` 使用的双向 `Stream`。
     */
    private spawnAgentStream(): Stream {
        log.debug(`Spawning ACP agent: ${this.config.command} ${this.config.args.join(' ')}`);

        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(this.config.command, this.config.args, {
                cwd: this.config.cwd,
                env: this.config.env,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
        } catch (err) {
            const agentErr = AgentError.fromError(err, {
                kind: 'spawn',
                prefix: `Failed to spawn '${this.config.command}'`,
            });
            this.terminalError = agentErr;
            throw agentErr;
        }

        this.child = child;

        child.stderr.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            this.appendStderr(text);
            const trimmed = text.trim();
            if (trimmed.length > 0) {
                log.debug(`[${this.config.provider} stderr] ${trimmed}`);
            }
        });

        child.on('error', (err) => {
            if (!this.closing) {
                this.terminalError = AgentError.fromError(err, {
                    kind: 'spawn',
                    prefix: `Failed to spawn '${this.config.command}'`,
                });
            }
        });

        child.on('exit', (code, signal) => {
            if (!this.closing && this.terminalError === undefined) {
                this.terminalError = AgentError.processExit(
                    this.config.command,
                    code,
                    signal,
                    this.stderrBuffer,
                );
            }
        });

        return ndJsonStream(
            Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        );
    }

    /**
     * 将子进程标准错误输出追加到滚动缓冲区，超出 `MAX_STDERR_CHARS` 上限时截断保留尾部内容以供异常诊断。
     *
     * @param chunk - 本次从子进程 `stderr` 读取到的文本片段。
     */
    private appendStderr(chunk: string): void {
        this.stderrBuffer += chunk;
        if (this.stderrBuffer.length > MAX_STDERR_CHARS) {
            this.stderrBuffer = this.stderrBuffer.slice(
                this.stderrBuffer.length - MAX_STDERR_CHARS,
            );
        }
    }

    /**
     * 将底层传输或子进程异常统一转换为 `AgentError`。
     * 若遇到连接刚关闭的竞态报错，会短暂等待以捕获子进程真实退出码或启动错误（如 `ENOENT`）。
     *
     * @param err - 捕获到的原始错误。
     * @param prefix - 构造错误描述时使用的上下文前缀。
     * @returns 标准化后的 `AgentError` 实例。
     */
    private async normalizeFailure(err: unknown, prefix: string): Promise<AgentError> {
        if (err instanceof AgentError) {
            return err;
        }

        // ChildProcess 'error' (e.g. ENOENT) can fire one tick after stdout closes the stream.
        if (
            !this.terminalError &&
            !this.closing &&
            this.child &&
            err instanceof Error &&
            err.message === 'ACP connection closed'
        ) {
            await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 15);
                t.unref?.();
            });
        }

        if (this.terminalError) {
            return this.terminalError;
        }

        return AgentError.fromError(err, { prefix });
    }

    /**
     * 优雅终止仍处于运行中的 Agent 子进程（无参数）：先发送 `SIGTERM` 等待退出，超时后发送 `SIGKILL` 强制结束。
     */
    private async cleanupProcess(): Promise<void> {
        const child = this.child;
        this.child = undefined;
        if (!child || child.exitCode !== null || child.signalCode !== null) {
            return;
        }

        await new Promise<void>((resolve) => {
            let settled = false;
            const finish = (): void => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(killTimer);
                child.removeListener('exit', finish);
                resolve();
            };

            const killTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill('SIGKILL');
                }
                finish();
            }, GRACEFUL_EXIT_TIMEOUT_MS);
            killTimer.unref?.();

            child.once('exit', finish);
            try {
                child.kill('SIGTERM');
            } catch {
                finish();
            }
        });
    }
}
