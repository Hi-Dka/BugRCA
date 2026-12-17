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
                `No permission handler registered for tool call ${request.toolCall.toolCallId} (kind=${String(kind ?? 'none')}); failing closed`,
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
