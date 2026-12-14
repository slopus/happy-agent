import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
    HappyAgentClient,
    messageModeSchema,
    modelDefinitionSchema,
    orchestrationOptionSchema,
    providerModelReferenceSchema,
    type MessageMode,
} from "../sources/index.js";

const mode: MessageMode = {
    effort: "max",
    modelId: "claude-code/opus",
    permissionMode: "auto",
    providerId: "claude_code",
    serviceTier: null,
};

const ultraCode = {
    id: "ultracode",
    label: "Ultra Code",
    description: "Orchestrates subagents and uses more of the account's usage.",
};

const model = {
    contextWindow: 1_000_000,
    defaultEffort: "high",
    efforts: ["high", "xhigh", "max"],
    name: "Claude Code · Opus",
    serviceTiers: [],
};

describe("orchestration protocol", () => {
    it("reads a mode with no orchestration, a null one, or a 1–64 character ID", () => {
        expect(Value.Check(messageModeSchema, mode)).toBe(true);
        for (const orchestration of [null, "ultracode", "x".repeat(64)]) {
            expect(Value.Check(messageModeSchema, { ...mode, orchestration })).toBe(true);
        }
        for (const orchestration of ["", "x".repeat(65), 1, true]) {
            expect(Value.Check(messageModeSchema, { ...mode, orchestration })).toBe(false);
        }
    });

    it("reads the Mode menu on a model definition and a provider's override, and its absence", () => {
        const menu = [{ id: null, label: "Standard" }, ultraCode];
        expect(Value.Check(modelDefinitionSchema, model)).toBe(true);
        expect(Value.Check(modelDefinitionSchema, { ...model, orchestrationOptions: menu })).toBe(
            true,
        );
        const reference = { enabled: true, id: "claude-code/opus" };
        expect(Value.Check(providerModelReferenceSchema, reference)).toBe(true);
        expect(
            Value.Check(providerModelReferenceSchema, {
                ...reference,
                orchestrationOptions: [{ id: null, label: "Standard" }],
            }),
        ).toBe(true);
        const malformed = [{ id: "ultracode" }];
        expect(
            Value.Check(modelDefinitionSchema, { ...model, orchestrationOptions: malformed }),
        ).toBe(false);
        expect(
            Value.Check(providerModelReferenceSchema, {
                ...reference,
                orchestrationOptions: malformed,
            }),
        ).toBe(false);
    });

    it("requires an ID and a label on each option, with an optional description", () => {
        expect(Value.Check(orchestrationOptionSchema, ultraCode)).toBe(true);
        expect(Value.Check(orchestrationOptionSchema, { id: null, label: "Standard" })).toBe(true);
        expect(Value.Check(orchestrationOptionSchema, { id: "ultracode" })).toBe(false);
        expect(Value.Check(orchestrationOptionSchema, { label: "Ultra Code" })).toBe(false);
        expect(Value.Check(orchestrationOptionSchema, { ...ultraCode, description: 1 })).toBe(
            false,
        );
    });

    it("sends a chosen orchestration unchanged and leaves a null one out for older daemons", async () => {
        const bodies: unknown[] = [];
        const fetch: typeof globalThis.fetch = async (_input, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({});
        };
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });
        const chosen = Object.freeze({ ...mode, orchestration: "ultracode" });
        const standard = Object.freeze({ ...mode, orchestration: null });

        await client.sendMessage("agent", { text: "Plan it", mode: chosen });
        await client.sendMessage("agent", { text: "Continue", mode: standard });
        await client.invokeSlashCommand("agent", "review", { mode: standard });

        expect(bodies).toEqual([
            { text: "Plan it", mode: chosen },
            { text: "Continue", mode },
            { mode },
        ]);
        expect(standard.orchestration).toBeNull();
    });

    it("keeps an older daemon working only while no orchestration is chosen, so apps gate it on the route's menu", async () => {
        // An older daemon rejects any mode field it does not know.
        const known = new Set(["providerId", "modelId", "effort", "serviceTier", "permissionMode"]);
        const fetch: typeof globalThis.fetch = async (_input, init) => {
            const body = JSON.parse(String(init?.body)) as { mode: Record<string, unknown> };
            return Object.keys(body.mode).every((key) => known.has(key))
                ? Response.json({})
                : Response.json(
                      { error: "Unknown mode field.", code: "invalid_request" },
                      { status: 400 },
                  );
        };
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });

        await expect(
            client.sendMessage("agent", {
                text: "Continue",
                mode: { ...mode, orchestration: null },
            }),
        ).resolves.toBeDefined();
        await expect(
            client.sendMessage("agent", {
                text: "Plan it",
                mode: { ...mode, orchestration: "ultracode" },
            }),
        ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    });

    it("saves a draft with its chosen orchestration and leaves a null one out", async () => {
        const bodies: unknown[] = [];
        const fetch: typeof globalThis.fetch = async (_input, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({});
        };
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });
        const chosen = Object.freeze({ ...mode, text: "Plan it", orchestration: "ultracode" });
        const standard = Object.freeze({ ...mode, text: "Plan it", orchestration: null });

        await client.saveAgentDraft("agent", { draft: chosen, updatedAt: 7 });
        await client.saveAgentDraft("agent", { draft: standard, updatedAt: 8 });

        expect(bodies).toEqual([
            { draft: chosen, updatedAt: 7 },
            { draft: { ...mode, text: "Plan it" }, updatedAt: 8 },
        ]);
    });
});
