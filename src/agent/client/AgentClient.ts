import { methods } from '@agentclientprotocol/sdk';
import { logger } from '../../utils/logger';
import { AgentError } from '../errors/AgentError';
import { PermissionPolicy } from '../policy/PermissionPolicy';
import { type AgentConfig, type ResolvedAgentConfig } from '../types/AgentConfig';
import {
    type AgentCapabilities,
    type CreateSessionOptions,
    type InitializeResponse,
    type LoadSessionOptions,
} from '../types/SessionTypes';
import { AcpTransport, type AcpTransportTarget } from './AcpTransport';
import { AgentSession, type AgentSessionMetadata } from './AgentSession';
import { resolveAgentConfig, validateAbsolutePath } from './presets';

const log = logger.tag('AgentClient');

/**
 * 解析并校验创建或加载会话时使用的目录路径。
 * 确保传入的工作目录和附加目录均为非空绝对路径；未提供 `cwdInput` 时回退到默认工作目录 `defaultCwd`。
 *
 * @param cwdInput - 可选的会话工作目录路径；未传时使用 `defaultCwd`。
 * @param additionalInput - 可选的附加可访问目录路径列表；传入后会逐项校验是否为绝对路径。
 * @param defaultCwd - 客户端默认工作目录，当 `cwdInput` 未定义时作为兜底目录。
 * @returns 包含校验后的主工作目录 `cwd` 与可选附加目录数组 `additionalDirectories` 的对象。
 */
function resolveSessionPaths(
    cwdInput: string | undefined,
    additionalInput: readonly string[] | undefined,
    defaultCwd: string,
): { cwd: string; additionalDirectories: string[] | undefined } {
    const cwd = cwdInput !== undefined ? validateAbsolutePath(cwdInput, 'cwd') : defaultCwd;
    if (additionalInput === undefined) {
        return { cwd, additionalDirectories: undefined };
    }
    const validated = additionalInput.map((dir, index) =>
        validateAbsolutePath(dir, `additionalDirectories[${index}]`),
    );
    return { cwd, additionalDirectories: validated };
}

/**
 * 统一的 ACP（Agent Client Protocol）客户端门面类，负责启动、握手并管理与 `opencode` 或 `agy` 编码 Agent 的会话。
 */
export class AgentClient {
    private readonly config: ResolvedAgentConfig;
    private readonly permissionPolicy: PermissionPolicy;
    private readonly transport: AcpTransport;
    private readonly sessions = new Map<string, AgentSession>();
    private connectPromise: Promise<InitializeResponse> | undefined;

    /**
     * 创建 `AgentClient` 实例，校验并补全客户端配置，同时初始化权限策略与底层 ACP 传输层。
     *
     * @param config - Agent 客户端配置对象（包含 `provider`、`cwd`，以及可选的启动命令、环境变量、超时时间、权限策略及回调等）。
     * @param customTarget - 可选的自定义传输目标（如测试场景注入的 `Stream` 或 `AgentApp`）；未传时自动拉起子进程通信。
     */
    constructor(config: AgentConfig, customTarget?: AcpTransportTarget) {
        this.config = resolveAgentConfig(config);
        this.permissionPolicy = new PermissionPolicy(
            config.permissionPolicy,
            config.onPermissionRequest,
        );
        this.transport = new AcpTransport(this.config, this.permissionPolicy, customTarget);
    }

    /**
     * 检查当前客户端与底层 ACP 传输连接是否已建立且处于可用状态（无参数）。
     *
     * @returns 已连接且握手完成、无致命错误时返回 `true`，否则返回 `false`。
     */
    isConnected(): boolean {
        return this.transport.isConnected;
    }

    /**
     * 获取最近一次 ACP `initialize` 握手返回的初始化响应信息（无参数）。
     *
     * @returns 已连接时返回 `InitializeResponse`，未完成连接或已关闭时返回 `undefined`。
     */
    getInitializeInfo(): InitializeResponse | undefined {
        return this.transport.getInitializeInfo();
    }

    /**
     * 获取已连接 Agent 在初始化握手中声明的能力集（无参数）。
     *
     * @returns `AgentCapabilities` 能力对象；未握手或未声明能力时返回 `undefined`。
     */
    getCapabilities(): AgentCapabilities | undefined {
        return this.transport.getInitializeInfo()?.agentCapabilities;
    }

    /**
     * 建立底层传输连接并完成 ACP `initialize` 握手（无参数）。
     * 支持幂等与并发去重：若已连接直接复用结果，若连接正在进行中则共享同一 `Promise`。
     *
     * @returns 握手成功后返回的 `InitializeResponse`。
     */
    async connect(): Promise<InitializeResponse> {
        const existing = this.transport.getInitializeInfo();
        if (this.transport.isConnected && existing) {
            return existing;
        }
        if (this.connectPromise) {
            return this.connectPromise;
        }

        this.connectPromise = this.transport.connect();
        try {
            return await this.connectPromise;
        } finally {
            this.connectPromise = undefined;
        }
    }

    /**
     * 在已连接的 Agent 上创建一个新的对话会话。
     *
     * @param options - 可选创建会话配置：包含工作目录 `cwd`、附加目录 `additionalDirectories`、挂载的 `mcpServers` 列表及请求超时 `timeoutMs`。
     * @returns 绑定了新生成 `sessionId` 的 `AgentSession` 会话句柄。
     */
    async newSession(options: CreateSessionOptions = {}): Promise<AgentSession> {
        this.ensureConnected();

        const { cwd, additionalDirectories } = resolveSessionPaths(
            options.cwd,
            options.additionalDirectories,
            this.config.cwd,
        );

        const response = await this.transport.request(
            methods.agent.session.new,
            {
                cwd,
                mcpServers: options.mcpServers ? [...options.mcpServers] : [],
                ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
            },
            { timeoutMs: options.timeoutMs },
        );

        return this.createSessionHandle(response.sessionId, {
            modes: response.modes,
            configOptions: response.configOptions,
        });
    }

    /**
     * 根据已有 `sessionId` 加载历史会话；调用前会校验会话 ID、目标路径及 Agent 的 `loadSession` 能力支持。
     *
     * @param options - 加载会话配置：包含必填的 `sessionId`，以及可选的 `cwd`、`additionalDirectories`、`mcpServers` 和 `timeoutMs`。
     * @returns 绑定了对应 `sessionId` 的 `AgentSession` 会话句柄。
     */
    async loadSession(options: LoadSessionOptions): Promise<AgentSession> {
        this.ensureConnected();

        if (typeof options.sessionId !== 'string' || options.sessionId.trim().length === 0) {
            throw AgentError.validation('sessionId must be a non-empty string');
        }

        const capabilities = this.getCapabilities();
        if (capabilities?.loadSession !== true) {
            throw AgentError.capability(
                `Agent '${this.config.provider}' does not advertise loadSession capability`,
            );
        }

        const { cwd, additionalDirectories } = resolveSessionPaths(
            options.cwd,
            options.additionalDirectories,
            this.config.cwd,
        );

        const response = await this.transport.request(
            methods.agent.session.load,
            {
                sessionId: options.sessionId,
                cwd,
                mcpServers: options.mcpServers ? [...options.mcpServers] : [],
                ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
            },
            { timeoutMs: options.timeoutMs },
        );

        return this.createSessionHandle(options.sessionId, {
            modes: response.modes,
            configOptions: response.configOptions,
        });
    }

    /**
     * 销毁所有已创建的会话句柄并关闭底层 ACP 传输及子进程（无参数）。
     */
    async close(): Promise<void> {
        for (const session of [...this.sessions.values()]) {
            session.dispose();
        }
        this.sessions.clear();
        await this.transport.close();
        log.info(`AgentClient closed (${this.config.provider})`);
    }

    /**
     * 断言客户端当前处于已连接状态，未连接时抛出 `AgentError`（`state` 分类）（无参数）。
     */
    private ensureConnected(): void {
        if (!this.transport.isConnected) {
            throw AgentError.state('AgentClient is not connected; call connect() first');
        }
    }

    /**
     * 创建并登记 `AgentSession` 实例；若同 `sessionId` 已存在旧句柄会先将其销毁，并在会话销毁时自动清理映射表。
     *
     * @param sessionId - ACP 会话唯一标识。
     * @param metadata - 可选会话元数据（包含初始模式 `modes` 与配置项 `configOptions`）。
     * @returns 新创建并已登记的 `AgentSession` 实例。
     */
    private createSessionHandle(
        sessionId: string,
        metadata?: AgentSessionMetadata,
    ): AgentSession {
        const previous = this.sessions.get(sessionId);
        if (previous) {
            previous.dispose();
        }
        const session = new AgentSession(sessionId, this.transport, metadata, (id) => {
            if (this.sessions.get(id) === session) {
                this.sessions.delete(id);
            }
        });
        this.sessions.set(sessionId, session);
        return session;
    }
}
