import { type CardActionEvent, type MessageEvent } from '../event';
import { type FeishuCardPayload } from '../message';
import { type ReceiverTarget, type SendMessageResult } from '../types';

export const GATEWAY_AUTH_ERROR_CODES = [
    'UNAUTHORIZED',
    'FORBIDDEN',
    'ROUTE_CONFLICT',
    'INVALID_AUTH',
] as const;

export type GatewayAuthErrorCode = (typeof GATEWAY_AUTH_ERROR_CODES)[number];

export type GatewayCardPayload = FeishuCardPayload | Record<string, unknown> | string;

/**
 * Represents a client-to-gateway authentication frame sent after opening a WebSocket connection.
 */
export interface AuthFrame {
    type: 'auth';
    email: string;
    password: string;
    claimedChatIds: string[];
    clientId?: string;
    clientVersion?: string;
}

/**
 * Represents a client-to-gateway heartbeat ping frame carrying the client timestamp.
 */
export interface PingFrame {
    type: 'ping';
    ts: number;
}

/**
 * Represents a client-to-gateway RPC request to send a Feishu interactive card to a target chat or user.
 */
export interface RpcSendCardFrame {
    type: 'rpc.send_card';
    rpcId: string;
    target?: ReceiverTarget;
    card: GatewayCardPayload;
    uuid?: string;
}

/**
 * Represents a client-to-gateway RPC request to reply to an existing Feishu message with an interactive card.
 */
export interface RpcReplyCardFrame {
    type: 'rpc.reply_card';
    rpcId: string;
    messageId: string;
    card: GatewayCardPayload;
    uuid?: string;
}

/**
 * Represents a client-to-gateway RPC request to update an existing Feishu interactive card message in place.
 */
export interface RpcPatchCardFrame {
    type: 'rpc.patch_card';
    rpcId: string;
    messageId: string;
    card: GatewayCardPayload;
}

/**
 * Represents a client-to-gateway RPC request to upload a base64-encoded PNG image via Feishu `im.v1.image.create`.
 */
export interface RpcUploadImageFrame {
    type: 'rpc.upload_image';
    rpcId: string;
    imageBase64: string;
    imageType?: 'message' | 'avatar';
}

/**
 * Represents a client-to-gateway response frame returning the outcome of a forwarded Feishu card action callback.
 */
export interface CardActionResultFrame {
    type: 'event.card_action_result';
    callbackId: string;
    response?: Record<string, unknown>;
    error?: string;
}

export type ClientToGatewayFrame =
    | AuthFrame
    | PingFrame
    | RpcSendCardFrame
    | RpcReplyCardFrame
    | RpcPatchCardFrame
    | RpcUploadImageFrame
    | CardActionResultFrame;

/**
 * Represents a gateway-to-client frame confirming successful authentication and reporting the assigned client ID and bound chats.
 */
export interface AuthOkFrame {
    type: 'auth_ok';
    clientId: string;
    email: string;
    botOpenId?: string;
    boundChatIds: string[];
}

/**
 * Represents a gateway-to-client frame rejecting an authentication attempt with an error code and message.
 */
export interface AuthErrorFrame {
    type: 'auth_error';
    code: GatewayAuthErrorCode;
    message: string;
}

/**
 * Represents a gateway-to-client heartbeat pong frame echoing the ping timestamp.
 */
export interface PongFrame {
    type: 'pong';
    ts: number;
}

/**
 * Represents a gateway-to-client control frame notifying a client that its connection is being terminated and why.
 */
export interface KickFrame {
    type: 'kick';
    reason: string;
}

/**
 * Represents a gateway-to-client event frame forwarding an incoming Feishu message event to the owning client.
 */
export interface EventMessageFrame {
    type: 'event.message';
    event: MessageEvent;
}

/**
 * Represents a gateway-to-client event frame forwarding a Feishu card action callback along with its correlation `callbackId`.
 */
export interface EventCardActionFrame {
    type: 'event.card_action';
    callbackId: string;
    event: CardActionEvent;
}

/**
 * Represents a gateway-to-client frame carrying the success result or error details for a prior client RPC request.
 */
export interface RpcResultFrame {
    type: 'rpc.result';
    rpcId: string;
    ok: boolean;
    result?: SendMessageResult;
    imageKey?: string;
    error?: string;
    code?: number;
}

export type GatewayToClientFrame =
    | AuthOkFrame
    | AuthErrorFrame
    | PongFrame
    | KickFrame
    | EventMessageFrame
    | EventCardActionFrame
    | RpcResultFrame;
