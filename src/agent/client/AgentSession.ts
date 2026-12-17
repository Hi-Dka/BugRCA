import { methods } from '@agentclientprotocol/sdk';
import { logger } from '../../utils/logger';
import { AgentError } from '../errors/AgentError';
import {
    type ContentBlock,
    type PromptOptions,
    type PromptResult,
    type SessionConfigOption,
    type SessionModeState,
    type SessionNotification,
    type SessionUpdate,
    type SessionUpdateHandler,
} from '../types/SessionTypes';
import { type AcpTransport } from './AcpTransport';

const log = logger.tag('AgentSession');

export interface AgentSessionMetadata {
    modes?: SessionModeState | null | undefined;
    configOptions?: readonly SessionConfigOption[] | null | undefined;
}

interface ActiveTurnBuffer {
    updates: SessionUpdate[];
    text: string;
    thoughts: string;
    sawToolBoundary: boolean;
}

/**
 * 将多种格式的提示词输入标准化为 `ContentBlock` 数组，以符合 ACP `session/prompt` 协议要求。
 *
 * @param input - 提示词输入，支持纯文本字符串、单个 `ContentBlock` 对象或 `ContentBlock` 只读数组。
 * @returns 标准化后的 `ContentBlock[]` 数组（字符串会被包装为文本块 `{ type: 'text', text: input }`）。
 */
function normalizePromptBlocks(
    input: string | ContentBlock | readonly ContentBlock[],
): ContentBlock[] {
    if (typeof input === 'string') {
        return [{ type: 'text', text: input }];
    }
    if (Array.isArray(input)) {
        return [...input];
    }
    return [input as ContentBlock];
}

/**
 * 表示绑定到单个 `sessionId` 的活跃 ACP 对话会话，负责提示词交互、增量输出聚合、事件分发及生命周期清理。
 */
export class AgentSession {
    public readonly modes: SessionModeState | undefined;
    public readonly configOptions: SessionConfigOption[] | undefined;

    private readonly updateHandlers = new Set<SessionUpdateHandler>();
    private readonly unregisterListener: () => void;
    private dispatchChain: Promise<void> = Promise.resolve();
    private activeTurn: ActiveTurnBuffer | undefined;
    private disposed = false;

    /**
     * 创建 `AgentSession` 实例，保存会话元数据并向传输层注册当前 `sessionId` 的推送监听器。
     *
     * @param sessionId - 当前会话的唯一标识。
     * @param transport - 底层 ACP 传输实例，用于发送请求/通知及订阅会话推送。
     * @param metadata - 可选的会话元数据（包含 `modes` 和 `configOptions`），默认为空对象。
     * @param onDispose - 可选的销毁回调，在会话调用 `dispose()` 时触发以通知上层清理映射。
     */
    constructor(
        public readonly sessionId: string,
        private readonly transport: AcpTransport,
        metadata: AgentSessionMetadata = {},
        private readonly onDispose?: (sessionId: string) => void,
    ) {
        this.modes = metadata.modes ?? undefined;
        this.configOptions = metadata.configOptions ? [...metadata.configOptions] : undefined;
        this.unregisterListener = this.transport.registerSessionListener(
            sessionId,
            (notification) => {
                this.handleNotification(notification);
            },
        );
    }

    /**
     * 获取当前会话是否已被销毁（无参数）。
     *
     * @returns 已销毁返回 `true`，仍可交互返回 `false`。
     */
    get isDisposed(): boolean {
        return this.disposed;
    }

    /**
     * 注册会话增量更新回调，接收 Agent 推送的消息分片、思考过程或工具调用状态。
     *
     * @param handler - 接收 `SessionNotification` 的监听函数（支持同步或异步返回 `Promise`）。
     * @returns 用于注销该监听器的无参清理函数。
     */
    onUpdate(handler: SessionUpdateHandler): () => void {
        if (this.disposed) {
            throw AgentError.state(`Session '${this.sessionId}' is already disposed`);
        }
        this.updateHandlers.add(handler);
        return () => {
            this.updateHandlers.delete(handler);
        };
    }

    /**
     * 向当前会话发送一轮提示词并等待响应完成（同一会话不支持并发多个进行中的轮次）。
     * 期间会自动聚合文本与思考增量并保存全部更新记录；支持外部 `AbortSignal` 取消，超时后会自动发送取消通知。
     *
     * @param input - 提示词内容，支持纯文本字符串、单个 `ContentBlock` 或 `ContentBlock` 数组。
     * @param options - 可选的轮次控制参数：包含请求超时 `timeoutMs` 与外部中止信号 `signal`。
     * @returns 本轮完整执行结果 `PromptResult`（包含停止原因 `stopReason`、拼接文本 `text`、思考内容 `thoughts`、更新序列 `updates` 及原始响应 `response`）。
     */
    async prompt(
        input: string | ContentBlock | readonly ContentBlock[],
        options?: PromptOptions,
    ): Promise<PromptResult> {
        if (this.disposed) {
            throw AgentError.state(`Session '${this.sessionId}' is already disposed`);
        }
        if (this.activeTurn) {
            throw AgentError.state(`Session '${this.sessionId}' already has an active prompt turn`);
        }

        const blocks = normalizePromptBlocks(input);
        const turn: ActiveTurnBuffer = {
            updates: [],
            text: '',
            thoughts: '',
            sawToolBoundary: false,
        };
        this.activeTurn = turn;

        let abortRequested = false;
        const onAbort = (): void => {
            abortRequested = true;
            void this.cancel().catch((err: unknown) => {
                log.debug(
                    `Failed to send cancel during abort for ${this.sessionId}: ${String(err)}`,
                );
            });
        };

        if (options?.signal) {
            if (options.signal.aborted) {
                this.activeTurn = undefined;
                throw AgentError.state(
                    `Prompt for session '${this.sessionId}' aborted before start`,
                );
            }
            options.signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
            const response = await this.transport.request(
                methods.agent.session.prompt,
                {
                    sessionId: this.sessionId,
                    prompt: blocks,
                },
                options,
            );

            await this.dispatchChain;

            return {
                sessionId: this.sessionId,
                stopReason: response.stopReason,
                text: turn.text,
                thoughts: turn.thoughts,
                updates: turn.updates,
                response,
            };
        } catch (err) {
            if (err instanceof AgentError && err.kind === 'timeout' && !abortRequested) {
                try {
                    await this.cancel();
                } catch (cancelErr) {
                    log.debug(
                        `Failed to send session/cancel after timeout for ${this.sessionId}: ${String(cancelErr)}`,
                    );
                }
            }
            await this.dispatchChain;
            throw err;
        } finally {
            options?.signal?.removeEventListener('abort', onAbort);
            this.activeTurn = undefined;
        }
    }

    /**
     * 向 Agent 发送 `session/cancel` 通知，请求中止当前会话正在进行的生成或工具执行（无参数）。
     */
    async cancel(): Promise<void> {
        if (this.disposed) {
            throw AgentError.state(`Session '${this.sessionId}' is already disposed`);
        }
        await this.transport.notify(methods.agent.session.cancel, {
            sessionId: this.sessionId,
        });
    }

    /**
     * 销毁当前会话（幂等操作）：注销传输层监听器、清空全部更新回调并触发 `onDispose`（无参数）。
     */
    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.unregisterListener();
        this.updateHandlers.clear();
        this.activeTurn = undefined;
        this.onDispose?.(this.sessionId);
    }

    /**
     * 处理从传输层收到的 `session/update` 通知：
     * 若当前存在进行中的轮次，则记录更新并拼接消息/思考增量；随后按顺序异步通知已注册的监听器。
     *
     * @param notification - 传输层投递的 `SessionNotification` 通知对象。
     */
    private handleNotification(notification: SessionNotification): void {
        if (this.disposed) {
            return;
        }

        const { update } = notification;
        if (this.activeTurn) {
            this.activeTurn.updates.push(update);
            if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
                if (
                    this.activeTurn.sawToolBoundary &&
                    this.activeTurn.text.length > 0 &&
                    !this.activeTurn.text.endsWith('\n')
                ) {
                    this.activeTurn.text += '\n\n';
                }
                this.activeTurn.sawToolBoundary = false;
                this.activeTurn.text += update.content.text;
            } else if (
                update.sessionUpdate === 'tool_call' ||
                update.sessionUpdate === 'tool_call_update'
            ) {
                this.activeTurn.sawToolBoundary = true;
            } else if (
                update.sessionUpdate === 'agent_thought_chunk' &&
                update.content.type === 'text'
            ) {
                this.activeTurn.thoughts += update.content.text;
            }
        }

        if (this.updateHandlers.size === 0) {
            return;
        }

        const handlers = [...this.updateHandlers];
        this.dispatchChain = this.dispatchChain.then(async () => {
            for (const handler of handlers) {
                if (this.disposed) {
                    return;
                }
                try {
                    await handler(notification);
                } catch (err) {
                    log.error(
                        `Error in session update handler (${this.sessionId}): ${String(err)}`,
                    );
                }
            }
        });
    }
}
