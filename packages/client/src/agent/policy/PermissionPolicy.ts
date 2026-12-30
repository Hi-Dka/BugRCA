import { logger } from '@bugrca/shared';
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

export {
    createReadOnlyExecutePermissionHandler,
    isDefaultReadOnlyExecuteHandler,
    isSafeReadOnlyCommand,
} from './readOnlyCommandGuard';

const log = logger.tag('PermissionPolicy');

const DEFAULT_READ_ONLY_KINDS: readonly ToolKind[] = ['read', 'search', 'think'];

/**
 * Finds the first permission option matching `preferred`, falling back to `fallback` when no preferred match exists.
 *
 * @param options - Available permission options offered by the agent.
 * @param preferred - Primary option kind to search for.
 * @param fallback - Optional secondary option kind to use if `preferred` is absent.
 * @returns The matching `PermissionOption`, or `undefined` if neither kind is present.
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
 * Builds a normalized `PermissionRequestContext` from an incoming ACP `RequestPermissionRequest`.
 * Copies optional tool-call metadata (`kind`, `name`, `title`, `status`, `locations`, `rawInput`) only when defined and non-null.
 *
 * @param request - Raw ACP permission request payload.
 * @returns The constructed `PermissionRequestContext` passed to permission handlers.
 */
function buildPermissionContext(request: RequestPermissionRequest): PermissionRequestContext {
    const { toolCall } = request;
    const context: PermissionRequestContext = {
        sessionId: request.sessionId,
        toolCallId: toolCall.toolCallId,
        options: request.options,
        rawRequest: request,
    };

    if (toolCall.kind !== undefined && toolCall.kind !== null) context.kind = toolCall.kind;
    if (toolCall.name !== undefined && toolCall.name !== null) context.name = toolCall.name;
    if (toolCall.title !== undefined && toolCall.title !== null) context.title = toolCall.title;
    if (toolCall.status !== undefined) context.status = toolCall.status;
    if (toolCall.locations !== undefined) context.locations = toolCall.locations;
    if (toolCall.rawInput !== undefined) context.rawInput = toolCall.rawInput;

    return context;
}

/**
 * Builds a `RequestPermissionResponse` selecting a specific permission option ID.
 *
 * @param optionId - Identifier of the selected permission option.
 * @returns A `RequestPermissionResponse` with outcome `'selected'`.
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
 * Builds a `RequestPermissionResponse` indicating that the permission request was cancelled.
 *
 * @returns A `RequestPermissionResponse` with outcome `'cancelled'`.
 */
function cancelledResponse(): RequestPermissionResponse {
    return {
        outcome: {
            outcome: 'cancelled',
        },
    };
}

/**
 * Evaluates ACP `session/request_permission` requests with read-only auto-approval
 * and fail-closed fallback for all other tool calls.
 */
export class PermissionPolicy {
    private readonly readOnlyKinds: ReadonlySet<ToolKind>;
    private readonly fallbackBehavior: FallbackPermissionBehavior;
    private readonly handler: PermissionRequestHandler | undefined;

    /**
     * Creates a `PermissionPolicy` with configured read-only tool kinds, fail-closed fallback behavior, and an optional custom decision handler.
     *
     * @param config - Optional policy configuration overriding `readOnlyKinds` and `fallbackBehavior`.
     * @param handler - Optional callback invoked for non-read-only tool calls.
     */
    constructor(config?: PermissionPolicyConfig, handler?: PermissionRequestHandler) {
        this.readOnlyKinds = new Set(config?.readOnlyKinds ?? DEFAULT_READ_ONLY_KINDS);
        this.fallbackBehavior = config?.fallbackBehavior ?? 'reject_once';
        this.handler = handler;
    }

    /**
     * Checks whether a tool kind is included in this policy's auto-approved read-only set.
     *
     * @param kind - Tool kind reported by the agent, or `null`/`undefined`.
     * @returns `true` if `kind` is configured as read-only; otherwise `false`.
     */
    isReadOnlyKind(kind: ToolKind | null | undefined): boolean {
        return kind !== undefined && kind !== null && this.readOnlyKinds.has(kind);
    }

    /**
     * Evaluates an incoming ACP permission request by auto-approving read-only tools, delegating other tools to `handler`, and failing closed on missing options, missing handlers, or handler errors.
     *
     * @param request - Incoming `RequestPermissionRequest` from the agent.
     * @returns The resolved `RequestPermissionResponse` to return to the agent.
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
     * Translates a handler's `PermissionDecision` into an ACP `RequestPermissionResponse` using the available request options.
     * Falls back to `applyFallback` or `cancelledResponse` when the requested option kind is unavailable or an explicit selection has an empty `optionId`.
     *
     * @param decision - Decision returned by the permission request handler.
     * @param options - Available permission options offered by the agent.
     * @returns The corresponding `RequestPermissionResponse`.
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
     * Applies the configured fail-closed fallback (`'cancel'` or rejecting via `reject_once`/`reject_always`) when a request cannot be approved.
     *
     * @param options - Available permission options offered by the agent.
     * @returns A rejection or cancellation `RequestPermissionResponse`.
     */
    private applyFallback(options: readonly PermissionOption[]): RequestPermissionResponse {
        if (this.fallbackBehavior === 'cancel') {
            return cancelledResponse();
        }
        const rejectOption = findOptionByKind(options, 'reject_once', 'reject_always');
        return rejectOption ? selectOptionResponse(rejectOption.optionId) : cancelledResponse();
    }
}
