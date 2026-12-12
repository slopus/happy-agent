import { Value } from "@sinclair/typebox/value";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
    HappyAgentClient,
    imageBlockSchema,
    type AgentBootstrapResponse,
    type MessageCreatedPayload,
    type MessageHistoryResponse,
    type SendMessageRequest,
    type SendMessageResponse,
} from "../sources/index.js";

const blob = "ab01".repeat(16);
const image = { type: "image", mimeType: "image/png", blob } as const;
const inline = { type: "image", mimeType: "image/jpeg", data: "/9j/" } as const;

describe("message images", () => {
    it("requests references on message and event routes while accepting older inline responses", async () => {
        const requests: Request[] = [];
        const client = new HappyAgentClient({
            endpoint: "http://cluster",
            fetch: async (input, init) => {
                const request = new Request(input, init);
                requests.push(request);
                if (request.headers.get("accept") === "text/event-stream") {
                    return new Response(
                        'event: hello\ndata: {"cursor":"c0","gap":false,"resumed":true,"connectedAt":1}\n\n',
                    );
                }
                return Response.json({ message: { content: [inline] } });
            },
        });
        const sent = await client.sendMessage("agent", {
            text: "Hello",
            content: [inline],
            mode: {
                providerId: "provider",
                modelId: "model",
                effort: "medium",
                permissionMode: "auto",
                serviceTier: null,
            },
        });
        expect(sent.message.content).toEqual([inline]);
        expect(await requests[0]?.json()).toMatchObject({ content: [inline] });
        await client.getMessages("agent");
        await client.getAgentBootstrap("agent");
        await client.getDesktopBootstrap();
        await client.getEvents();
        for await (const frame of client.streamEvents({ lastEventId: "c0" })) {
            expect(frame.kind).toBe("hello");
        }
        expect(requests).toHaveLength(6);
        for (const request of requests) expect(request.headers.get("x-happy-image-refs")).toBe("1");
    });

    it("accepts inline images and references in responses, and only inline uploads", () => {
        type Upload = NonNullable<SendMessageRequest["content"]>[number];
        expectTypeOf(inline).toMatchTypeOf<Upload>();
        expectTypeOf(image).not.toMatchTypeOf<Upload>();
        type History = MessageHistoryResponse["runs"][number]["messages"][number];
        type Pending = AgentBootstrapResponse["pending"][number];
        type Sent = SendMessageResponse["message"];
        type Live = MessageCreatedPayload["message"];
        expectTypeOf([inline, image]).toMatchTypeOf<
            History["content"] & Pending["content"] & Sent["content"] & Live["content"]
        >();
        expect(Value.Check(imageBlockSchema, inline)).toBe(true);
        expect(Value.Check(imageBlockSchema, image)).toBe(true);
        for (const invalid of [
            { type: "image", mimeType: "image/png" },
            { ...image, data: "AA==" },
            { ...image, mimeType: "image/svg+xml" },
            { ...image, blob: blob.toUpperCase() },
            { ...image, blob: blob.slice(1) },
        ]) {
            expect(Value.Check(imageBlockSchema, invalid)).toBe(false);
        }
    });

    it.each(["image/png", "image/jpeg", "image/webp", "image/gif"] as const)(
        "downloads %s on demand with credentials and supports conditional reads",
        async (mimeType) => {
            const reference = { ...image, mimeType };
            expectTypeOf(reference).toMatchTypeOf<
                SendMessageResponse["message"]["content"][number]
            >();
            expect(Value.Check(imageBlockSchema, reference)).toBe(true);
            const requests: Request[] = [];
            const data = new Uint8Array([0, 127, 255]);
            const etag = `"${blob}"`;
            const client = new HappyAgentClient({
                endpoint: "http://cluster/prefix?route=one",
                token: "credential",
                fetch: async (input, init) => {
                    const request = new Request(input, init);
                    requests.push(request);
                    if (new URL(request.url).pathname.endsWith("/messages")) {
                        return Response.json({
                            runs: [{ messages: [{ content: [reference, inline] }] }],
                        });
                    }
                    if (request.headers.get("if-none-match") === etag) {
                        return new Response(null, { status: 304 });
                    }
                    return new Response(data, { headers: { "content-type": mimeType, etag } });
                },
            });
            const history = await client.getMessages("agent/1");
            expect(history.runs[0]?.messages[0]?.content).toEqual([reference, inline]);
            expect(requests).toHaveLength(1);

            const content = await client.getMessageImage("agent/1", "message/2", blob);
            expect(content).toEqual({ contentType: mimeType, data: data.buffer, etag });
            expect(requests[1]?.url).toBe(
                `http://cluster/prefix/v0/agents/agent%2F1/messages/message%2F2/images/${blob}?route=one`,
            );
            expect(requests[1]?.method).toBe("GET");
            expect(requests[1]?.headers.get("authorization")).toBe("Bearer credential");
            expect(requests[1]?.headers.get("accept")).toBe("image/*");
            expect(requests[1]?.headers.has("x-happy-image-refs")).toBe(false);
            expect(
                await client.getMessageImage("agent/1", "message/2", blob, { ifNoneMatch: etag }),
            ).toBeNull();
        },
    );

    it("rejects invalid digests locally and surfaces a missing image", async () => {
        const client = new HappyAgentClient({
            endpoint: "http://cluster",
            token: "credential",
            fetch: async () =>
                Response.json({ error: "Image not found.", code: "not_found" }, { status: 404 }),
        });
        await expect(client.getMessageImage("a", "m", "..")).rejects.toThrow("invalid");
        await expect(client.getMessageImage("a", "m", blob)).rejects.toMatchObject({ status: 404 });
    });
});
