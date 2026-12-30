import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import { messageSendBodySchema, projectCloneBodySchema } from "../../sources/api/ApiSchemas.js";

const message = {
    mode: {
        effort: "medium",
        modelId: "openai/gpt-5.6-sol",
        permissionMode: "auto",
        providerId: "codex",
        serviceTier: null,
    },
    text: "Continue.",
} as const;

describe("messageSendBodySchema", () => {
    it("accepts retired reply provenance as opaque data without requiring its former schema", () => {
        for (const quickReply of [null, {}, { future: true }, "legacy"])
            expect(Value.Check(messageSendBodySchema, { ...message, quickReply })).toBe(true);
    });
    it("accepts one tool request among ordinary content, with optional exact arguments", () => {
        for (const request of [
            { type: "tool_call_request", name: "list_skills" },
            {
                type: "tool_call_request",
                name: "load_skill",
                arguments: { name: "browser", arguments: "Open a page", nested: [null, true, 3] },
            },
        ]) {
            expect(
                Value.Check(messageSendBodySchema, {
                    ...message,
                    content: [
                        { type: "text", text: "Before" },
                        request,
                        { type: "image", mimeType: "image/png", data: "abc" },
                    ],
                }),
            ).toBe(true);
        }
    });

    it("accepts text and image content without any tool request", () => {
        const text = { type: "text", text: "Look at this" };
        const image = { type: "image", mimeType: "image/png", data: "abc" };
        for (const content of [[text], [text, image], [image], [image, image], []])
            expect(Value.Check(messageSendBodySchema, { ...message, content })).toBe(true);
    });

    it("rejects multiple requests and malformed request arguments", () => {
        const request = { type: "tool_call_request", name: "list_skills" };
        for (const content of [
            [request, request],
            [{ ...request, name: "" }],
            [{ ...request, arguments: null }],
            [{ ...request, arguments: [] }],
            [{ ...request, unexpected: true }],
        ])
            expect(Value.Check(messageSendBodySchema, { ...message, content })).toBe(false);
    });

    it("accepts nullable opaque request profiles up to 512 characters", () => {
        expect(Value.Check(messageSendBodySchema, message)).toBe(true);
        expect(Value.Check(messageSendBodySchema, { ...message, profile: null })).toBe(true);
        expect(Value.Check(messageSendBodySchema, { ...message, profile: "x".repeat(512) })).toBe(
            true,
        );
        expect(Value.Check(messageSendBodySchema, { ...message, profile: "x".repeat(513) })).toBe(
            false,
        );
    });
});

describe("projectCloneBodySchema", () => {
    it("accepts HTTPS and SSH Git remote addresses", () => {
        for (const url of [
            "https://git.example.test/team/example.git",
            "ssh://git@git.example.test/team/example.git",
            "git@git.example.test:team/example.git",
        ]) {
            expect(
                Value.Check(projectCloneBodySchema, {
                    name: "example",
                    source: { kind: "git", url },
                }),
            ).toBe(true);
        }
    });

    it("rejects username and password clone credentials", () => {
        expect(
            Value.Check(projectCloneBodySchema, {
                credentials: { username: "user", password: "token" },
                name: "private",
                source: { kind: "git", url: "https://git.example.test/team/private.git" },
            }),
        ).toBe(false);
    });

    it.each([
        "file:///tmp/repository",
        "https://token:secret@git.example.test/team/private.git",
        "https://git.example.test/team/private.git?ref=main",
        "ssh://git:secret@git.example.test/team/private.git",
        "git@git.example.test:",
        "ext::sh",
    ])("rejects an invalid remote before project creation: %s", (url) => {
        expect(
            Value.Check(projectCloneBodySchema, {
                name: "private",
                source: { kind: "git", url },
            }),
        ).toBe(false);
    });
});
