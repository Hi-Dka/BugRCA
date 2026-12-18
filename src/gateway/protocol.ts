import {
    type CardActionEvent,
    type FeishuCardPayload,
    type MessageEvent,
    type ReceiverTarget,
    type SendMessageResult,
} from '../notification';
import { isRecord } from '../utils';

export type GatewayAuthErrorCode =
    | 'UNAUTHORIZED'
    | 'FORBIDDEN'
    | 'ROUTE_CONFLICT'
    | 'INVALID_AUTH';

export interface AuthFrame {
    type: 'auth';
    email: string;
    password: string;
    claimedChatIds: string[];
    clientId?: string;
    clientVersion?: string;
}

export interface PingFrame {
    type: 'ping';
    ts: number;
}

export interface RpcSendCardFrame {
    type: 'rpc.send_card';
    rpcId: string;
    target?: ReceiverTarget;
    card: FeishuCardPayload | Record<string, unknown> | string;
    uuid?: string;
}

export interface RpcReplyCardFrame {
    type: 'rpc.reply_card';
    rpcId: string;
    messageId: string;
    card: FeishuCardPayload | Record<string, unknown> | string;
    uuid?: string;
}

export interface RpcPatchCardFrame {
    type: 'rpc.patch_card';
    rpcId: string;
    messageId: string;
    card: FeishuCardPayload | Record<string, unknown> | string;
}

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
    | CardActionResultFrame;

export interface AuthOkFrame {
    type: 'auth_ok';
    clientId: string;
    email: string;
    botOpenId?: string;
    boundChatIds: string[];
}

export interface AuthErrorFrame {
    type: 'auth_error';
    code: GatewayAuthErrorCode;
    message: string;
}

export interface PongFrame {
    type: 'pong';
    ts: number;
}

export interface KickFrame {
    type: 'kick';
    reason: string;
}

export interface EventMessageFrame {
    type: 'event.message';
    event: MessageEvent;
}

export interface EventCardActionFrame {
    type: 'event.card_action';
    callbackId: string;
    event: CardActionEvent;
}

export interface RpcResultFrame {
    type: 'rpc.result';
    rpcId: string;
    ok: boolean;
    result?: SendMessageResult;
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

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isReceiverTarget(value: unknown): value is ReceiverTarget {
    if (!isRecord(value)) {
        return false;
    }
    const type = value['type'];
    const id = value['id'];
    return (
        (type === 'chat_id' ||
            type === 'open_id' ||
            type === 'user_id' ||
            type === 'email' ||
            type === 'union_id') &&
        typeof id === 'string' &&
        id.length > 0
    );
}

function isCardPayloadOrString(
    value: unknown,
): value is FeishuCardPayload | Record<string, unknown> | string {
    return typeof value === 'string' || isRecord(value);
}

function isAuthErrorCode(value: unknown): value is GatewayAuthErrorCode {
    return (
        value === 'UNAUTHORIZED' ||
        value === 'FORBIDDEN' ||
        value === 'ROUTE_CONFLICT' ||
        value === 'INVALID_AUTH'
    );
}

/**
 * Parses a JSON frame received by the gateway server from a local BugRCA client.
 */
export function parseClientToGatewayFrame(raw: string): ClientToGatewayFrame | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
        return undefined;
    }

    switch (parsed['type']) {
        case 'auth': {
            if (
                typeof parsed['email'] !== 'string' ||
                typeof parsed['password'] !== 'string' ||
                !isStringArray(parsed['claimedChatIds'])
            ) {
                return undefined;
            }
            const frame: AuthFrame = {
                type: 'auth',
                email: parsed['email'],
                password: parsed['password'],
                claimedChatIds: parsed['claimedChatIds'],
            };
            if (typeof parsed['clientId'] === 'string') frame.clientId = parsed['clientId'];
            if (typeof parsed['clientVersion'] === 'string') {
                frame.clientVersion = parsed['clientVersion'];
            }
            return frame;
        }
        case 'ping': {
            if (typeof parsed['ts'] !== 'number' || !Number.isFinite(parsed['ts'])) {
                return undefined;
            }
            return { type: 'ping', ts: parsed['ts'] };
        }
        case 'rpc.send_card': {
            if (
                typeof parsed['rpcId'] !== 'string' ||
                !isCardPayloadOrString(parsed['card'])
            ) {
                return undefined;
            }
            if (parsed['target'] !== undefined && !isReceiverTarget(parsed['target'])) {
                return undefined;
            }
            const frame: RpcSendCardFrame = {
                type: 'rpc.send_card',
                rpcId: parsed['rpcId'],
                card: parsed['card'],
            };
            if (parsed['target'] !== undefined) frame.target = parsed['target'];
            if (typeof parsed['uuid'] === 'string') frame.uuid = parsed['uuid'];
            return frame;
        }
        case 'rpc.reply_card': {
            if (
                typeof parsed['rpcId'] !== 'string' ||
                typeof parsed['messageId'] !== 'string' ||
                !isCardPayloadOrString(parsed['card'])
            ) {
                return undefined;
            }
            const frame: RpcReplyCardFrame = {
                type: 'rpc.reply_card',
                rpcId: parsed['rpcId'],
                messageId: parsed['messageId'],
                card: parsed['card'],
            };
            if (typeof parsed['uuid'] === 'string') frame.uuid = parsed['uuid'];
            return frame;
        }
        case 'rpc.patch_card': {
            if (
                typeof parsed['rpcId'] !== 'string' ||
                typeof parsed['messageId'] !== 'string' ||
                !isCardPayloadOrString(parsed['card'])
            ) {
                return undefined;
            }
            return {
                type: 'rpc.patch_card',
                rpcId: parsed['rpcId'],
                messageId: parsed['messageId'],
                card: parsed['card'],
            };
        }
        case 'event.card_action_result': {
            if (typeof parsed['callbackId'] !== 'string') {
                return undefined;
            }
            const frame: CardActionResultFrame = {
                type: 'event.card_action_result',
                callbackId: parsed['callbackId'],
            };
            if (isRecord(parsed['response'])) frame.response = parsed['response'];
            if (typeof parsed['error'] === 'string') frame.error = parsed['error'];
            return frame;
        }
        default:
            return undefined;
    }
}

/**
 * Parses a JSON frame received by a local BugRCA client from the gateway server.
 */
export function parseGatewayToClientFrame(raw: string): GatewayToClientFrame | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
        return undefined;
    }

    switch (parsed['type']) {
        case 'auth_ok': {
            if (
                typeof parsed['clientId'] !== 'string' ||
                typeof parsed['email'] !== 'string' ||
                !isStringArray(parsed['boundChatIds'])
            ) {
                return undefined;
            }
            const frame: AuthOkFrame = {
                type: 'auth_ok',
                clientId: parsed['clientId'],
                email: parsed['email'],
                boundChatIds: parsed['boundChatIds'],
            };
            if (typeof parsed['botOpenId'] === 'string') {
                frame.botOpenId = parsed['botOpenId'];
            }
            return frame;
        }
        case 'auth_error': {
            if (!isAuthErrorCode(parsed['code']) || typeof parsed['message'] !== 'string') {
                return undefined;
            }
            return {
                type: 'auth_error',
                code: parsed['code'],
                message: parsed['message'],
            };
        }
        case 'pong': {
            if (typeof parsed['ts'] !== 'number' || !Number.isFinite(parsed['ts'])) {
                return undefined;
            }
            return { type: 'pong', ts: parsed['ts'] };
        }
        case 'kick': {
            if (typeof parsed['reason'] !== 'string') {
                return undefined;
            }
            return { type: 'kick', reason: parsed['reason'] };
        }
        case 'event.message': {
            const event = parsed['event'];
            if (
                !isRecord(event) ||
                typeof event['messageId'] !== 'string' ||
                typeof event['chatId'] !== 'string' ||
                typeof event['chatType'] !== 'string' ||
                typeof event['messageType'] !== 'string' ||
                typeof event['content'] !== 'string'
            ) {
                return undefined;
            }
            return {
                type: 'event.message',
                event: event as unknown as MessageEvent,
            };
        }
        case 'event.card_action': {
            const event = parsed['event'];
            if (typeof parsed['callbackId'] !== 'string' || !isRecord(event)) {
                return undefined;
            }
            return {
                type: 'event.card_action',
                callbackId: parsed['callbackId'],
                event: event as unknown as CardActionEvent,
            };
        }
        case 'rpc.result': {
            if (typeof parsed['rpcId'] !== 'string' || typeof parsed['ok'] !== 'boolean') {
                return undefined;
            }
            const frame: RpcResultFrame = {
                type: 'rpc.result',
                rpcId: parsed['rpcId'],
                ok: parsed['ok'],
            };
            if (isRecord(parsed['result']) && typeof parsed['result']['messageId'] === 'string') {
                frame.result = parsed['result'] as unknown as SendMessageResult;
            }
            if (typeof parsed['error'] === 'string') frame.error = parsed['error'];
            if (typeof parsed['code'] === 'number') frame.code = parsed['code'];
            return frame;
        }
        default:
            return undefined;
    }
}
