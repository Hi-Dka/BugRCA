import {
    type PermissionOption,
    type PermissionOptionKind,
    type RequestPermissionRequest,
    type RequestPermissionResponse,
    type ToolCallUpdate,
    type ToolKind,
} from '@agentclientprotocol/sdk';

export type {
    PermissionOption,
    PermissionOptionKind,
    RequestPermissionRequest,
    RequestPermissionResponse,
    ToolCallUpdate,
    ToolKind,
};

export type PermissionDecision =
    | 'allow_once'
    | 'allow_always'
    | 'reject_once'
    | 'reject_always'
    | 'cancel'
    | { outcome: 'selected'; optionId: string };

export interface PermissionRequestContext {
    sessionId: string;
    toolCallId: string;
    kind?: ToolKind;
    name?: string;
    title?: string;
    status?: ToolCallUpdate['status'];
    locations?: ToolCallUpdate['locations'];
    rawInput?: unknown;
    options: readonly PermissionOption[];
    rawRequest: RequestPermissionRequest;
}

export type PermissionRequestHandler = (
    context: PermissionRequestContext,
) => Promise<PermissionDecision> | PermissionDecision;

export type FallbackPermissionBehavior = 'reject_once' | 'cancel';

export interface PermissionPolicyConfig {
    readOnlyKinds?: readonly ToolKind[] | undefined;
    fallbackBehavior?: FallbackPermissionBehavior | undefined;
}
