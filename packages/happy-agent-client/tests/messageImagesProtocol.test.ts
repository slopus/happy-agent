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
    it("accepts inline images and PNG references in responses, and only inline uploads", () => {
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
            { ...image, mimeType: "image/jpeg" },
            { ...image, blob: blob.toUpperCase() },
            { ...image, blob: blob.slice(1) },
        ]) {
            expect(Value.Check(imageBlockSchema, invalid)).toBe(false);
        }
    });

    it("downloads bytes only on demand with credentials and supports conditional reads", async () => {
        const requests: Request[] = [];
        const data = new Uint8Array([137, 80, 78, 71]);
        const etag = `"${blob}"`;
        const client = new HappyAgentClient({
            endpoint: "http://cluster/prefix?route=one",
            token: "credential",
            fetch: async (input, init) => {
                const request = new Request(input, init);
                requests.push(request);
                if (new URL(request.url).pathname.endsWith("/messages")) {
                    return Response.json({ runs: [{ messages: [{ content: [image, inline] }] }] });
                }
                if (request.headers.get("if-none-match") === etag) {
                    return new Response(null, { status: 304 });
                }
                return new Response(data, { headers: { "content-type": "image/png", etag } });
            },
        });
        const history = await client.getMessages("agent/1");
        expect(history.runs[0]?.messages[0]?.content).toEqual([image, inline]);
        expect(requests).toHaveLength(1);

        const content = await client.getMessageImage("agent/1", "message/2", blob);
        expect(content).toEqual({ contentType: "image/png", data: data.buffer, etag });
        expect(requests[1]?.url).toBe(
            `http://cluster/prefix/v0/agents/agent%2F1/messages/message%2F2/images/${blob}?route=one`,
        );
        expect(requests[1]?.method).toBe("GET");
        expect(requests[1]?.headers.get("authorization")).toBe("Bearer credential");
        expect(requests[1]?.headers.get("accept")).toBe("image/*");
        expect(
            await client.getMessageImage("agent/1", "message/2", blob, { ifNoneMatch: etag }),
        ).toBeNull();
    });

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
