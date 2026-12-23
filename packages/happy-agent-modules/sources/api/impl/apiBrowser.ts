import type { ServerResponse } from "node:http";

import { Type } from "@sinclair/typebox";

import {
    BROWSER_MAX_MESSAGES_PER_POST,
    BROWSER_MAX_URL_LENGTH,
    BROWSER_RECORD_FRAME,
    BROWSER_STREAM_CONTENT_TYPE,
    BrowserError,
    encodeBrowserMessageRecord,
    encodeBrowserRecord,
    type BrowserViewerSink,
} from "../../browser/index.js";
import { ApiError } from "../ApiError.js";

const exact = { additionalProperties: false } as const;

export const browserEmptyBodySchema = Type.Object({}, exact);
export const browserNewTabBodySchema = Type.Object(
    {
        url: Type.Optional(Type.String({ minLength: 1, maxLength: BROWSER_MAX_URL_LENGTH })),
        activate: Type.Optional(Type.Boolean()),
    },
    exact,
);
export const browserNavigateBodySchema = Type.Object(
    { url: Type.String({ minLength: 1, maxLength: BROWSER_MAX_URL_LENGTH }) },
    exact,
);
export const browserViewerMessagesBodySchema = Type.Object(
    { messages: Type.Array(Type.Unknown(), { maxItems: BROWSER_MAX_MESSAGES_PER_POST }) },
    exact,
);

/** The largest `POST /v0/browser/viewers/:viewerId/messages` body; pasted text is the bulk. */
export const BROWSER_MESSAGES_MAX_BYTES = 2 * 1024 * 1024;
/** The largest text message a browser WebSocket accepts. */
export const BROWSER_WEBSOCKET_MAX_MESSAGE_BYTES = 1024 * 1024;

/** A phone's browser WebSocket, as both runtimes' servers present it. */
export interface BrowserWebSocket {
    /** Text for a JSON message, bytes for a frame packet. */
    send(data: string | Uint8Array): void;
    close(code: number, reason: string): void;
    readonly bufferedAmount: number;
}

export interface BrowserWebSocketBinding {
    /** One text message, or `undefined` for a binary one, which viewers never send. */
    message(text: string | undefined): void;
    closed(): void;
}

export function browserApiError(error: unknown): ApiError | undefined {
    if (!(error instanceof BrowserError)) return undefined;
    switch (error.code) {
        case "browser_unavailable":
            return new ApiError(503, "browser_unavailable", error.message);
        case "browser_in_window":
            return new ApiError(409, "browser_in_window", error.message);
        case "invalid_request":
            return new ApiError(400, "invalid_request", error.message);
        case "not_found":
            return new ApiError(404, "not_found", error.message);
    }
}

/**
 * The viewer stream as one long HTTP response, for clients that reach the daemon through an
 * ordinary request proxy. Records carry the same messages and frame packets a WebSocket would.
 */
export function browserHttpStreamSink(response: ServerResponse): BrowserViewerSink {
    response.writeHead(200, {
        "cache-control": "no-store",
        connection: "keep-alive",
        "content-type": BROWSER_STREAM_CONTENT_TYPE,
        "x-accel-buffering": "no",
    });
    response.flushHeaders();
    const write = (bytes: Uint8Array) => {
        if (!response.writableEnded && !response.destroyed) response.write(bytes);
    };
    return {
        sendMessage: (message) => write(encodeBrowserMessageRecord(message)),
        sendFrame: (packet) => write(encodeBrowserRecord(BROWSER_RECORD_FRAME, packet)),
        get bufferedAmount() {
            return response.writableLength;
        },
        close: () => {
            if (!response.writableEnded) response.end();
        },
    };
}

export function browserWebSocketSink(socket: BrowserWebSocket): BrowserViewerSink {
    return {
        sendMessage: (message) => socket.send(JSON.stringify(message)),
        sendFrame: (packet) => socket.send(packet),
        get bufferedAmount() {
            return socket.bufferedAmount;
        },
        close: (reason) => socket.close(1000, reason.slice(0, 120)),
    };
}

/** The optional `name` query parameter that labels a viewer for the others. */
export function browserViewerName(url: URL): string | null {
    const names = url.searchParams.getAll("name");
    if (names.length > 1) throw new ApiError(400, "invalid_request", "Give one viewer name.");
    const name = names[0]?.trim();
    return name === undefined || name === "" ? null : name.slice(0, 128);
}
