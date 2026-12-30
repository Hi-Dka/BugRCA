import { type CardActionEvent, type MessageEvent } from '../event';
import { type ReceiverTarget, type SendMessageResult } from '../types';
import {
    ParseError,
    asRecord,
    isRecord,
    optional,
    parseArray,
    parseBoolean,
    parseEnum,
    parseNonEmptyString,
    parseNumber,
    parseShape,
    parseString,
    type Parser,
} from '../../utils';
import {
    GATEWAY_AUTH_ERROR_CODES,
    type AuthErrorFrame,
    type AuthFrame,
    type AuthOkFrame,
    type CardActionResultFrame,
    type ClientToGatewayFrame,
    type EventCardActionFrame,
    type EventMessageFrame,
    type GatewayCardPayload,
    type GatewayToClientFrame,
    type KickFrame,
    type PingFrame,
    type PongFrame,
    type RpcPatchCardFrame,
    type RpcReplyCardFrame,
    type RpcResultFrame,
    type RpcSendCardFrame,
    type RpcUploadImageFrame,
} from './types';

const RECEIVER_TARGET_TYPES = ['chat_id', 'open_id', 'user_id', 'email', 'union_id'] as const;

const parseReceiverTarget = parseShape<ReceiverTarget>({
    type: parseEnum(RECEIVER_TARGET_TYPES),
    id: parseNonEmptyString,
});

/**
 * Validates that a card payload value is either a JSON string or a plain object record.
 *
 * @param value - Unknown value to validate as a card payload.
 * @param path - Dot-delimited field path included in thrown `ParseError` messages.
 * @returns The validated `GatewayCardPayload`.
 */
const parseCardPayload: Parser<GatewayCardPayload> = (
    value: unknown,
    path: string,
): GatewayCardPayload => {
    if (typeof value === 'string') {
        return value;
    }
    if (isRecord(value)) {
        return value;
    }
    throw new ParseError(path, 'card object or JSON string', value);
};

/**
 * Creates a parser that succeeds only when the input strictly equals the expected string literal.
 *
 * @param expected - Exact string literal value to match.
 * @returns A `Parser` that returns `expected` or throws a `ParseError` on mismatch.
 */
const parseLiteral = <const T extends string>(expected: T): Parser<T> => {
    return (value: unknown, path: string): T => {
        if (value !== expected) {
            throw new ParseError(path, expected, value);
        }
        return expected;
    };
};

const parseStringArray = parseArray(parseString);
const parseAuthErrorCode = parseEnum(GATEWAY_AUTH_ERROR_CODES);

const parseAuthFrame = parseShape<AuthFrame>({
    type: parseLiteral('auth'),
    email: parseString,
    password: parseString,
    claimedChatIds: parseStringArray,
    clientId: optional(parseString),
    clientVersion: optional(parseString),
});

const parsePingFrame = parseShape<PingFrame>({
    type: parseLiteral('ping'),
    ts: parseNumber,
});

const parseRpcSendCardFrame = parseShape<RpcSendCardFrame>({
    type: parseLiteral('rpc.send_card'),
    rpcId: parseString,
    target: optional(parseReceiverTarget),
    card: parseCardPayload,
    uuid: optional(parseString),
});

const parseRpcReplyCardFrame = parseShape<RpcReplyCardFrame>({
    type: parseLiteral('rpc.reply_card'),
    rpcId: parseString,
    messageId: parseString,
    card: parseCardPayload,
    uuid: optional(parseString),
});

const parseRpcPatchCardFrame = parseShape<RpcPatchCardFrame>({
    type: parseLiteral('rpc.patch_card'),
    rpcId: parseString,
    messageId: parseString,
    card: parseCardPayload,
});

const parseCardActionResultFrame = parseShape<CardActionResultFrame>({
    type: parseLiteral('event.card_action_result'),
    callbackId: parseString,
    response: optional(asRecord),
    error: optional(parseString),
});

const parseAuthOkFrame = parseShape<AuthOkFrame>({
    type: parseLiteral('auth_ok'),
    clientId: parseString,
    email: parseString,
    botOpenId: optional(parseString),
    boundChatIds: parseStringArray,
});

const parseAuthErrorFrame = parseShape<AuthErrorFrame>({
    type: parseLiteral('auth_error'),
    code: parseAuthErrorCode,
    message: parseString,
});

const parsePongFrame = parseShape<PongFrame>({
    type: parseLiteral('pong'),
    ts: parseNumber,
});

const parseKickFrame = parseShape<KickFrame>({
    type: parseLiteral('kick'),
    reason: parseString,
});

/**
 * Validates the required string fields of a forwarded Feishu `MessageEvent` payload.
 *
 * @param value - Unknown value to validate as a `MessageEvent`.
 * @param path - Dot-delimited field path included in thrown `ParseError` messages.
 * @returns The validated `MessageEvent` object.
 */
const parseForwardedMessageEvent: Parser<MessageEvent> = (
    value: unknown,
    path: string,
): MessageEvent => {
    const rec = asRecord(value, path);
    parseString(rec['messageId'], `${path}.messageId`);
    parseString(rec['chatId'], `${path}.chatId`);
    parseString(rec['chatType'], `${path}.chatType`);
    parseString(rec['messageType'], `${path}.messageType`);
    parseString(rec['content'], `${path}.content`);
    return rec as unknown as MessageEvent;
};

/**
 * Validates that a forwarded Feishu `CardActionEvent` payload is a plain object record.
 *
 * @param value - Unknown value to validate as a `CardActionEvent`.
 * @param path - Dot-delimited field path included in thrown `ParseError` messages.
 * @returns The validated `CardActionEvent` object.
 */
const parseForwardedCardActionEvent: Parser<CardActionEvent> = (
    value: unknown,
    path: string,
): CardActionEvent => {
    return asRecord(value, path) as unknown as CardActionEvent;
};

/**
 * Validates that an RPC `SendMessageResult` payload is an object containing a string `messageId`.
 *
 * @param value - Unknown value to validate as a `SendMessageResult`.
 * @param path - Dot-delimited field path included in thrown `ParseError` messages.
 * @returns The validated `SendMessageResult` object.
 */
const parseSendMessageResult: Parser<SendMessageResult> = (
    value: unknown,
    path: string,
): SendMessageResult => {
    const rec = asRecord(value, path);
    parseString(rec['messageId'], `${path}.messageId`);
    return rec as unknown as SendMessageResult;
};

const parseEventMessageFrame = parseShape<EventMessageFrame>({
    type: parseLiteral('event.message'),
    event: parseForwardedMessageEvent,
});

const parseEventCardActionFrame = parseShape<EventCardActionFrame>({
    type: parseLiteral('event.card_action'),
    callbackId: parseString,
    event: parseForwardedCardActionEvent,
});

const parseRpcUploadImageFrame = parseShape<RpcUploadImageFrame>({
    type: parseLiteral('rpc.upload_image'),
    rpcId: parseNonEmptyString,
    imageBase64: parseNonEmptyString,
    imageType: optional(parseEnum(['message', 'avatar'] as const)),
});

const parseRpcResultFrame = parseShape<RpcResultFrame>({
    type: parseLiteral('rpc.result'),
    rpcId: parseString,
    ok: parseBoolean,
    result: optional(parseSendMessageResult),
    imageKey: optional(parseString),
    error: optional(parseString),
    code: optional(parseNumber),
});

/**
 * Parses a raw JSON string into a plain object that contains a string `type` discriminator field.
 *
 * @param raw - Raw JSON text received over the WebSocket transport.
 * @returns The parsed record if valid JSON with a string `type` property; otherwise `undefined`.
 */
function parseJsonObject(raw: string): Record<string, unknown> | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    return isRecord(parsed) && typeof parsed['type'] === 'string' ? parsed : undefined;
}

/**
 * Parses and validates a raw JSON message sent from a client to the gateway into a typed `ClientToGatewayFrame`.
 *
 * @param raw - Raw JSON frame string received from a client WebSocket.
 * @returns The validated `ClientToGatewayFrame`, or `undefined` if the JSON is malformed, unknown, or fails schema validation.
 */
export function parseClientToGatewayFrame(raw: string): ClientToGatewayFrame | undefined {
    const parsed = parseJsonObject(raw);
    if (!parsed) {
        return undefined;
    }
    try {
        switch (parsed['type']) {
            case 'auth':
                return parseAuthFrame(parsed, 'frame');
            case 'ping':
                return parsePingFrame(parsed, 'frame');
            case 'rpc.send_card':
                return parseRpcSendCardFrame(parsed, 'frame');
            case 'rpc.reply_card':
                return parseRpcReplyCardFrame(parsed, 'frame');
            case 'rpc.patch_card':
                return parseRpcPatchCardFrame(parsed, 'frame');
            case 'rpc.upload_image':
                return parseRpcUploadImageFrame(parsed, 'frame');
            case 'event.card_action_result':
                return parseCardActionResultFrame(parsed, 'frame');
            default:
                return undefined;
        }
    } catch {
        return undefined;
    }
}

/**
 * Parses and validates a raw JSON message sent from the gateway to a client into a typed `GatewayToClientFrame`.
 *
 * @param raw - Raw JSON frame string received from the gateway WebSocket.
 * @returns The validated `GatewayToClientFrame`, or `undefined` if the JSON is malformed, unknown, or fails schema validation.
 */
export function parseGatewayToClientFrame(raw: string): GatewayToClientFrame | undefined {
    const parsed = parseJsonObject(raw);
    if (!parsed) {
        return undefined;
    }
    try {
        switch (parsed['type']) {
            case 'auth_ok':
                return parseAuthOkFrame(parsed, 'frame');
            case 'auth_error':
                return parseAuthErrorFrame(parsed, 'frame');
            case 'pong':
                return parsePongFrame(parsed, 'frame');
            case 'kick':
                return parseKickFrame(parsed, 'frame');
            case 'event.message':
                return parseEventMessageFrame(parsed, 'frame');
            case 'event.card_action':
                return parseEventCardActionFrame(parsed, 'frame');
            case 'rpc.result':
                return parseRpcResultFrame(parsed, 'frame');
            default:
                return undefined;
        }
    } catch {
        return undefined;
    }
}
