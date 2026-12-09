import { createId } from "@paralleldrive/cuid2";

import {
    BROWSER_MAX_UNACKED_FRAMES,
    type BrowserDaemonMessage,
    type BrowserViewerSink,
} from "../Browser.js";
import { encodeBrowserFramePacket } from "../browserStreamEncoding.js";
import type { BrowserSessionFrame } from "./BrowserSession.js";
import { jpegSize } from "./jpegSize.js";

/** A frame never acknowledged for this long no longer holds its place. */
const ACK_TIMEOUT_MS = 10_000;
/** Bytes a transport may hold unwritten before the viewer is too slow to keep. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
/** The widest picture any viewer gets. */
const MAX_FRAME_WIDTH = 2_560;

export interface BrowserViewport {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
}

/**
 * One viewer of the browser: what it has been sent and what it has acknowledged.
 *
 * It holds at most `BROWSER_MAX_UNACKED_FRAMES` frames in flight. A newer frame replaces one still
 * waiting, so a slow phone always gets the newest picture and never a queue. A frame much larger
 * than the viewer's own display is scaled down for it alone.
 */
export class BrowserViewer {
    readonly id = createId();
    readonly name: string | null;
    viewport: BrowserViewport | undefined;
    readonly #sink: BrowserViewerSink;
    readonly #inFlight = new Map<number, number>();
    #waiting: BrowserSessionFrame | undefined;
    #pumping = false;
    #nextFrameId = 1;
    #closed = false;
    /** Called when this viewer can take another frame. */
    readonly #onReady: () => void;

    constructor(name: string | null, sink: BrowserViewerSink, onReady: () => void) {
        this.name = name;
        this.#sink = sink;
        this.#onReady = onReady;
    }

    get closed(): boolean {
        return this.#closed;
    }

    /** True while this viewer could take another frame, counting the one waiting to be sent. */
    get ready(): boolean {
        return (
            !this.#closed &&
            this.#inFlight.size + (this.#waiting === undefined ? 0 : 1) < BROWSER_MAX_UNACKED_FRAMES
        );
    }

    get #hasRoom(): boolean {
        this.#expireAcks();
        return this.#inFlight.size < BROWSER_MAX_UNACKED_FRAMES;
    }

    send(message: BrowserDaemonMessage): void {
        if (this.#closed) return;
        try {
            this.#sink.sendMessage(message);
        } catch {
            this.close("The viewer connection failed.");
        }
    }

    offer(frame: BrowserSessionFrame): void {
        if (this.#closed) return;
        this.#waiting = frame;
        void this.#pump();
    }

    ack(frameId: number): void {
        if (!this.#inFlight.delete(frameId)) return;
        if (this.#waiting !== undefined) void this.#pump();
        else this.#onReady();
    }

    close(reason: string): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#waiting = undefined;
        try {
            this.#sink.close(reason);
        } catch {
            // Already gone.
        }
    }

    async #pump(): Promise<void> {
        if (this.#pumping) return;
        this.#pumping = true;
        try {
            while (this.#waiting !== undefined && !this.#closed && this.#hasRoom) {
                const frame = this.#waiting;
                this.#waiting = undefined;
                // The frame holds its place from now on, before it is scaled, so a frame that
                // arrives meanwhile sees this viewer as busy.
                const frameId = this.#nextFrameId++;
                this.#inFlight.set(frameId, Date.now());
                // A frame that cannot be scaled is sent as it is; the viewer scales it itself.
                const jpeg = await this.#scaled(frame).catch(() => frame.jpeg);
                if (this.#closed) return;
                if (this.#sink.bufferedAmount > MAX_BUFFERED_BYTES) {
                    this.close("The viewer connection is too slow.");
                    return;
                }
                const size = jpeg === frame.jpeg ? frame : (jpegSize(jpeg) ?? frame);
                this.#sink.sendFrame(
                    encodeBrowserFramePacket(
                        {
                            frameId,
                            tabId: frame.tabId,
                            width: size.width,
                            height: size.height,
                            viewportWidth: frame.viewportWidth,
                            viewportHeight: frame.viewportHeight,
                            timestamp: frame.timestamp,
                        },
                        jpeg,
                    ),
                );
            }
        } catch {
            this.close("The viewer connection failed.");
        } finally {
            this.#pumping = false;
        }
    }

    async #scaled(frame: BrowserSessionFrame): Promise<Buffer> {
        const viewport = this.viewport;
        if (viewport === undefined || frame.width === 0) return frame.jpeg;
        const width = Math.min(
            MAX_FRAME_WIDTH,
            Math.round(viewport.width * viewport.deviceScaleFactor),
        );
        if (frame.width <= width * 1.25) return frame.jpeg;
        const sharp = (await import("sharp")).default;
        return await sharp(frame.jpeg).resize({ width }).jpeg({ quality: 75 }).toBuffer();
    }

    #expireAcks(): void {
        const oldest = Date.now() - ACK_TIMEOUT_MS;
        for (const [frameId, sentAt] of this.#inFlight)
            if (sentAt < oldest) this.#inFlight.delete(frameId);
    }
}
