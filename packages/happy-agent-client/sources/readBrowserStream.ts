import type {
    BrowserDaemonMessage,
    BrowserFrame,
    BrowserFrameHeader,
    BrowserStreamItem,
} from "./protocol/browser.js";

/** The stream carried bytes this client cannot read as the documented framing. */
export class BrowserStreamProtocolError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "BrowserStreamProtocolError";
    }
}

/** The largest record a viewer stream carries; a frame is far below it. */
const MAX_RECORD_BYTES = 64 * 1024 * 1024;

/**
 * Reads one frame packet: `[u32 BE header length][header JSON][JPEG]`. A WebSocket viewer gets
 * one per binary message; the HTTP stream wraps each in a record.
 */
export function decodeBrowserFramePacket(packet: Uint8Array): BrowserFrame {
    if (packet.byteLength < 4) throw new BrowserStreamProtocolError("The frame is truncated.");
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const length = view.getUint32(0);
    if (4 + length > packet.byteLength)
        throw new BrowserStreamProtocolError("The frame header is truncated.");
    const header = JSON.parse(
        new TextDecoder().decode(packet.subarray(4, 4 + length)),
    ) as BrowserFrameHeader;
    return { header, jpeg: packet.subarray(4 + length) };
}

/**
 * Turns `GET /v0/browser/stream`'s body into messages and frames.
 *
 * The body is a sequence of records, `[u8 kind][u32 BE length][payload]`: kind 1 is one JSON
 * message, kind 2 one frame packet. Unknown kinds are skipped, so a newer daemon may add some.
 */
export async function* readBrowserStream(
    body: ReadableStream<Uint8Array>,
): AsyncGenerator<BrowserStreamItem> {
    const reader = body.getReader();
    let buffer: Uint8Array = new Uint8Array(0);
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer = concat(buffer, value);
            let offset = 0;
            while (buffer.byteLength - offset >= 5) {
                const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 5);
                const kind = view.getUint8(0);
                const length = view.getUint32(1);
                if (length > MAX_RECORD_BYTES)
                    throw new BrowserStreamProtocolError("A browser stream record is too large.");
                if (buffer.byteLength - offset - 5 < length) break;
                const payload = buffer.subarray(offset + 5, offset + 5 + length);
                offset += 5 + length;
                if (kind === 1)
                    yield {
                        kind: "message",
                        message: JSON.parse(
                            new TextDecoder().decode(payload),
                        ) as BrowserDaemonMessage,
                    };
                else if (kind === 2)
                    yield { kind: "frame", frame: decodeBrowserFramePacket(payload.slice()) };
            }
            buffer = buffer.slice(offset);
        }
        if (buffer.byteLength > 0)
            throw new BrowserStreamProtocolError("The browser stream ended inside a record.");
    } finally {
        reader.releaseLock();
    }
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
    if (first.byteLength === 0) return second;
    const joined = new Uint8Array(first.byteLength + second.byteLength);
    joined.set(first, 0);
    joined.set(second, first.byteLength);
    return joined;
}
