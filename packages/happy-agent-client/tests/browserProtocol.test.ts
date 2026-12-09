import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
    HappyAgentClient,
    decodeBrowserFramePacket,
    healthResponseSchema,
    type BrowserState,
    type BrowserStreamItem,
} from "../sources/index.js";

const state: BrowserState = {
    status: "running",
    application: { name: "Google Chrome", version: "158.0.8127.108" },
    revision: 3,
    activeTabId: "T1",
    tabs: [
        {
            id: "T1",
            url: "https://example.com/",
            title: "Example",
            loading: false,
            faviconUrl: null,
            canGoBack: false,
            canGoForward: false,
            openerId: null,
        },
    ],
    viewers: [{ id: "v1", name: "Desktop", controlling: true }],
    controllerId: "v1",
    prompts: [],
    downloads: [],
    crash: null,
};

function record(kind: number, payload: Uint8Array): Uint8Array {
    const bytes = new Uint8Array(5 + payload.length);
    const view = new DataView(bytes.buffer);
    view.setUint8(0, kind);
    view.setUint32(1, payload.length);
    bytes.set(payload, 5);
    return bytes;
}

function framePacket(frameId: number): Uint8Array {
    const header = new TextEncoder().encode(
        JSON.stringify({
            frameId,
            tabId: "T1",
            width: 2,
            height: 1,
            viewportWidth: 1,
            viewportHeight: 1,
            timestamp: 5,
        }),
    );
    const packet = new Uint8Array(4 + header.length + 3);
    new DataView(packet.buffer).setUint32(0, header.length);
    packet.set(header, 4);
    packet.set([0xff, 0xd8, 0xff], 4 + header.length);
    return packet;
}

describe("browser protocol", () => {
    it("reads the streaming viewer transport across arbitrary chunk boundaries", async () => {
        const hello = new TextEncoder().encode(
            JSON.stringify({ type: "hello", protocol: 1, viewerId: "v1", browser: state }),
        );
        const bytes = new Uint8Array([
            ...record(1, hello),
            ...record(9, new Uint8Array([1, 2, 3])),
            ...record(2, framePacket(7)),
        ]);
        const requests: { url: URL; init: RequestInit | undefined }[] = [];
        const client = new HappyAgentClient({
            endpoint: "http://daemon",
            token: "daemon-credential",
            fetch: async (input, init) => {
                requests.push({ url: new URL(input.toString()), init });
                if (init?.method === "POST") return new Response(null, { status: 204 });
                let at = 0;
                return new Response(
                    new ReadableStream<Uint8Array>({
                        pull: (controller) => {
                            if (at >= bytes.length) {
                                controller.close();
                                return;
                            }
                            controller.enqueue(bytes.slice(at, at + 3));
                            at += 3;
                        },
                    }),
                    { headers: { "content-type": "application/vnd.happy.browser-stream" } },
                );
            },
        });

        const items: BrowserStreamItem[] = [];
        for await (const item of client.streamBrowser({ name: "Desktop" })) items.push(item);
        await client.sendBrowserMessages("v1", [{ type: "ack", frameId: 7 }]);

        expect(items[0]).toEqual({
            kind: "message",
            message: { type: "hello", protocol: 1, viewerId: "v1", browser: state },
        });
        expect(items).toHaveLength(2);
        expect(items[1]).toMatchObject({ kind: "frame", frame: { header: { frameId: 7 } } });
        expect([...(items[1] as { frame: { jpeg: Uint8Array } }).frame.jpeg]).toEqual([
            0xff, 0xd8, 0xff,
        ]);
        expect(requests[0]!.url.pathname).toBe("/v0/browser/stream");
        expect(requests[0]!.url.searchParams.get("name")).toBe("Desktop");
        expect(requests[1]!.url.pathname).toBe("/v0/browser/viewers/v1/messages");
        expect(JSON.parse(String(requests[1]!.init?.body))).toEqual({
            messages: [{ type: "ack", frameId: 7 }],
        });
    });

    it("decodes a WebSocket frame packet and builds the attach address", () => {
        expect(decodeBrowserFramePacket(framePacket(3)).header.frameId).toBe(3);
        const client = new HappyAgentClient({ endpoint: "https://phone.example/base" });
        expect(client.browserAttachUrl("iPhone")).toBe(
            "https://phone.example/base/v0/browser/attach?name=iPhone",
        );
    });

    it("sends tab actions to their routes and accepts the browser capability", async () => {
        const calls: string[] = [];
        const client = new HappyAgentClient({
            endpoint: "http://daemon",
            fetch: async (input, init) => {
                calls.push(`${init?.method ?? "GET"} ${new URL(input.toString()).pathname}`);
                return Response.json({ browser: state });
            },
        });
        await client.browserTabAction("T1", "stop");
        await client.navigateBrowserTab("T1", "example.org");
        await client.closeBrowserTab("T1");
        await client.openBrowserWindow();
        expect(calls).toEqual([
            "POST /v0/browser/tabs/T1/stop",
            "POST /v0/browser/tabs/T1/navigate",
            "DELETE /v0/browser/tabs/T1",
            "POST /v0/browser/window",
        ]);
        expect(
            Value.Check(healthResponseSchema, {
                healthy: true,
                ready: true,
                status: "ready",
                version: { protocol: 35, daemon: "2026.12.1" },
                capabilities: { browser: true },
            }),
        ).toBe(true);
    });
});
