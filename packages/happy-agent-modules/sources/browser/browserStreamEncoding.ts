import type { BrowserDaemonMessage, BrowserFrameHeader } from "./Browser.js";

/**
 * The bytes of a viewer stream, shared by both transports.
 *
 * A frame packet is `[u32 BE header length][header JSON][JPEG]`. A WebSocket carries one packet
 * per binary message and one JSON message per text message. The streaming HTTP response has no
 * message boundaries, so it carries records: `[u8 kind][u32 BE length][payload]`, where kind 1 is
 * one JSON message and kind 2 is one frame packet.
 */
export const BROWSER_STREAM_CONTENT_TYPE = "application/vnd.happy.browser-stream";
export const BROWSER_RECORD_MESSAGE = 1;
export const BROWSER_RECORD_FRAME = 2;

export function encodeBrowserFramePacket(header: BrowserFrameHeader, jpeg: Uint8Array): Buffer {
    const json = Buffer.from(JSON.stringify(header), "utf8");
    const packet = Buffer.allocUnsafe(4 + json.length + jpeg.length);
    packet.writeUInt32BE(json.length, 0);
    json.copy(packet, 4);
    packet.set(jpeg, 4 + json.length);
    return packet;
}

export function encodeBrowserRecord(kind: 1 | 2, payload: Uint8Array): Buffer {
    const record = Buffer.allocUnsafe(5 + payload.length);
    record.writeUInt8(kind, 0);
    record.writeUInt32BE(payload.length, 1);
    record.set(payload, 5);
    return record;
}

export function encodeBrowserMessageRecord(message: BrowserDaemonMessage): Buffer {
    return encodeBrowserRecord(BROWSER_RECORD_MESSAGE, Buffer.from(JSON.stringify(message)));
}
