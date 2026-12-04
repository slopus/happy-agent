import { TypeCompiler } from "@sinclair/typebox/compiler";
import { Value } from "@sinclair/typebox/value";
import { describe, expect, it, vi } from "vitest";

import {
    HappyAgentClient,
    healthResponseSchema,
    modelDefinitionSchema,
    providerModelReferenceSchema,
    runSpeedSchema,
    sendMessageModeSchema,
    speedBillingSchema,
    speedPreferenceKey,
    speedPreferenceSchema,
    userSettingKeySchema,
    type HealthResponse,
    type HistoryRun,
    type RunSpeed,
    type SendMessageMode,
} from "../sources/index.js";

const legacyHealth = {
    healthy: true,
    ready: true,
    status: "ready",
    version: { protocol: 22, daemon: "0.4.1" },
} satisfies HealthResponse;

const mode = {
    effort: "high",
    modelId: "openai/model",
    permissionMode: "auto",
    providerId: "work",
    serviceTier: "priority",
} satisfies SendMessageMode;

const unconfirmed: RunSpeed = {
    requestedTier: "priority",
    resolvedTier: "priority",
    effectiveTier: null,
    evidence: "harness_acknowledged",
    outcome: "unconfirmed",
    reason: "provider_did_not_report",
};

const promotion = { label: "Promotional rate", endsAt: 2000 };
const promotedBilling = { status: "standard_rate", basis: "plan_allowance", promotion };
const paidBilling = {
    status: "additional_usage",
    basis: "credits",
    multiplier: 2,
    validUntil: 2000,
    offerId: "current-offer",
};
const genericOption = { id: "priority", label: "Fast" };
const routeOption = (billing: unknown) => ({
    ...genericOption,
    speed: { kind: "fast", change: "same_session", billing },
});
const model = {
    name: "Model",
    contextWindow: 1000,
    defaultEffort: "high",
    efforts: ["high"],
    serviceTiers: [genericOption.id],
    serviceTierOptions: [genericOption],
};

describe("Universal Speed protocol", () => {
    it("accepts a protocol 22 greeting and legacy menu without speed fields", () => {
        expect(Value.Check(healthResponseSchema, legacyHealth)).toBe(true);
        expect(
            Value.Check(healthResponseSchema, {
                ...legacyHealth,
                capabilities: { universalSpeed: true },
            }),
        ).toBe(true);
        expect(
            Value.Check(providerModelReferenceSchema, {
                id: "openai/model",
                enabled: true,
                serviceTierOptions: [
                    { id: null, label: "Auto" },
                    { id: "priority", label: "Fast" },
                ],
            }),
        ).toBe(true);
        expect(Value.Check(sendMessageModeSchema, mode)).toBe(true);
    });

    it("carries route billing and a finite promotion", () => {
        const billing = {
            status: "standard_rate",
            basis: "plan_allowance",
            multiplier: 1,
            validUntil: 1798761600000,
            promotion: { label: "Fast at the Standard rate", endsAt: 1798761600000 },
        };
        const route = (assessment: unknown) => ({
            id: "openai/model",
            enabled: true,
            serviceTierOptions: [
                {
                    id: "priority",
                    label: "Fast",
                    speed: {
                        kind: "fast",
                        change: "same_session",
                        billing: assessment,
                    },
                },
            ],
        });
        expect(Value.Check(providerModelReferenceSchema, route(billing))).toBe(true);
        expect(
            Value.Check(providerModelReferenceSchema, route({ ...billing, multiplier: 0 })),
        ).toBe(false);
        expect(
            Value.Check(providerModelReferenceSchema, route({ ...billing, validUntil: -1 })),
        ).toBe(false);
        expect(Value.Check(sendMessageModeSchema, { ...mode, speedOfferId: "" })).toBe(false);
        expect(Value.Check(sendMessageModeSchema, { ...mode, speedOfferId: "a".repeat(129) })).toBe(
            false,
        );
    });

    it("requires an actionable offer to have known additional-usage terms and an expiration", () => {
        const offer = {
            status: "additional_usage",
            basis: "credits",
            multiplier: 2,
            validUntil: 1798761600000,
            offerId: "current-offer",
        };
        expect(Value.Check(speedBillingSchema, offer)).toBe(true);
        expect(Value.Check(speedBillingSchema, { ...offer, basis: "unknown" })).toBe(false);
        expect(Value.Check(speedBillingSchema, { ...offer, status: "unknown" })).toBe(false);
        expect(Value.Check(speedBillingSchema, { ...offer, validUntil: undefined })).toBe(false);
        expect(Value.Check(speedBillingSchema, { status: "unknown", basis: "unknown" })).toBe(true);
    });

    it("requires a promotion's operational expiry at or before its end", () => {
        expect(Value.Check(speedBillingSchema, promotedBilling)).toBe(false);
        expect(Value.Check(speedBillingSchema, { ...promotedBilling, validUntil: 2001 })).toBe(
            false,
        );
        expect(Value.Check(speedBillingSchema, { ...promotedBilling, validUntil: 2000 })).toBe(
            true,
        );
        expect(
            Value.Check(speedBillingSchema, { ...paidBilling, promotion, validUntil: 2001 }),
        ).toBe(false);
        const compiled = TypeCompiler.Compile(speedBillingSchema);
        expect(compiled.Check({ ...promotedBilling, validUntil: 2000 })).toBe(true);
        expect(compiled.Check({ ...promotedBilling, validUntil: 2001 })).toBe(false);
    });

    it("keeps legacy shared model options and rejects route metadata in the shared catalog", () => {
        expect(Value.Check(modelDefinitionSchema, model)).toBe(true);
        expect(
            Value.Check(modelDefinitionSchema, {
                ...model,
                serviceTierOptions: [routeOption(paidBilling)],
            }),
        ).toBe(false);
        expect(
            Value.Check(modelDefinitionSchema, {
                ...model,
                serviceTierOptions: [{ ...genericOption, offerId: "leaked" }],
            }),
        ).toBe(false);
        expect(
            Value.Check(providerModelReferenceSchema, {
                id: "model",
                enabled: true,
                serviceTierOptions: [routeOption(paidBilling)],
            }),
        ).toBe(true);
    });

    it("exposes only current, valid billing from qualified model references", async () => {
        const now = vi.spyOn(Date, "now").mockReturnValue(1500);
        const fetch: typeof globalThis.fetch = async () =>
            Response.json({
                config: {
                    models: {
                        shared: {
                            ...model,
                            serviceTierOptions: [
                                { ...routeOption(paidBilling), offerId: "leaked" },
                            ],
                        },
                    },
                    providers: {
                        work: {
                            models: [
                                { id: "valid", serviceTierOptions: [routeOption(paidBilling)] },
                                {
                                    id: "missing",
                                    serviceTierOptions: [routeOption(promotedBilling)],
                                },
                                {
                                    id: "overrun",
                                    serviceTierOptions: [
                                        routeOption({
                                            ...paidBilling,
                                            promotion,
                                            validUntil: 2001,
                                        }),
                                    ],
                                },
                                {
                                    id: "expired",
                                    serviceTierOptions: [
                                        routeOption({ ...paidBilling, validUntil: 1500 }),
                                    ],
                                },
                            ],
                        },
                    },
                },
            });
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });

        try {
            const { config } = await client.getConfig();
            expect(config.models["shared"]?.serviceTierOptions).toEqual([genericOption]);
            expect(
                config.providers["work"]?.models.map(
                    ({ serviceTierOptions }) => serviceTierOptions,
                ),
            ).toEqual([
                [routeOption(paidBilling)],
                [genericOption],
                [genericOption],
                [genericOption],
            ]);
        } finally {
            now.mockRestore();
        }
    });

    it("rejects offers on Auto before sending any request", async () => {
        const auto = { ...mode, serviceTier: null };
        const invalid = { ...auto, speedOfferId: "current-offer" };
        const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });

        expect(Value.Check(sendMessageModeSchema, auto)).toBe(true);
        expect(Value.Check(sendMessageModeSchema, invalid)).toBe(false);
        // Exercise the runtime boundary against an untyped caller.
        await expect(
            client.sendMessage("agent", { text: "Continue", mode: invalid as SendMessageMode }),
        ).rejects.toThrow();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("sends an explicit offer only on the send call and preserves the legacy request shape", async () => {
        const bodies: unknown[] = [];
        const fetch: typeof globalThis.fetch = async (_input, init) => {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({});
        };
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });
        const paidMode = Object.freeze({ ...mode, speedOfferId: "current-offer", account: null });

        await client.sendMessage("agent", { text: "Continue", mode });
        await client.sendMessage("agent", { text: "Continue", mode: paidMode });
        await client.invokeSlashCommand("agent", "review", { mode: paidMode });
        await client.saveAgentDraft("agent", { draft: { ...paidMode, text: "Draft" } });

        expect(bodies).toEqual([
            { text: "Continue", mode },
            { text: "Continue", mode: { ...mode, speedOfferId: "current-offer" } },
            { mode },
            { draft: { ...mode, text: "Draft" } },
        ]);
        expect(paidMode.speedOfferId).toBe("current-offer");
    });

    it("requires provider evidence for a confirmed tier and keeps adjusted or mixed results readable", () => {
        expect(Value.Check(runSpeedSchema, unconfirmed)).toBe(true);
        expect(Value.Check(runSpeedSchema, { ...unconfirmed, effectiveTier: "priority" })).toBe(
            false,
        );
        expect(Value.Check(runSpeedSchema, { ...unconfirmed, outcome: "confirmed" })).toBe(false);
        expect(
            Value.Check(runSpeedSchema, {
                ...unconfirmed,
                outcome: "adjusted",
                reason: "promotion_expired",
                resolvedTier: "default",
            }),
        ).toBe(true);
        expect(
            Value.Check(runSpeedSchema, {
                effectiveTier: null,
                outcome: "mixed",
                evidence: "provider_reported",
            }),
        ).toBe(true);
    });

    it("reads the same provider-reported result in history and the terminal run event", async () => {
        const speed: RunSpeed = {
            requestedTier: "priority",
            resolvedTier: "priority",
            effectiveTier: "default",
            evidence: "provider_reported",
            outcome: "adjusted",
            reason: "provider_reported_different_tier",
        };
        const run: HistoryRun = {
            id: "run",
            startedAt: 1,
            endedAt: 2,
            status: "completed",
            reason: "completed",
            usage: {},
            costUsd: null,
            speed,
            messages: [],
        };
        const { messages: _messages, ...summary } = run;
        const fetch: typeof globalThis.fetch = async (input) =>
            String(input).includes("/messages")
                ? Response.json({ runs: [run], hasMore: false, cursor: "cursor" })
                : Response.json({
                      events: [
                          { type: "run.finished", payload: { agentId: "agent", run: summary } },
                      ],
                      cursor: "cursor",
                  });
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });

        expect(Value.Check(runSpeedSchema, speed)).toBe(true);
        expect((await client.getMessages("agent")).runs[0]?.speed).toEqual(speed);
        const event = (await client.getEvents()).events[0];
        expect(event?.type === "run.finished" && event.payload.run.speed).toEqual(speed);
    });

    it("rejects a mismatched tier marked confirmed in history, pulled events, and the live stream", async () => {
        const speed = {
            resolvedTier: "priority",
            effectiveTier: "default",
            evidence: "provider_reported",
            outcome: "confirmed",
        };
        expect(Value.Check(runSpeedSchema, speed)).toBe(false);
        expect(Value.Check(runSpeedSchema, { ...speed, effectiveTier: "priority" })).toBe(true);
        expect(Value.Check(runSpeedSchema, { ...speed, outcome: "adjusted" })).toBe(true);
        expect(TypeCompiler.Compile(runSpeedSchema).Check(speed)).toBe(false);

        const run = { id: "run", status: "completed", speed };
        const event = {
            cursor: "cursor",
            type: "run.finished",
            payload: { agentId: "agent", run },
        };
        const fetch: typeof globalThis.fetch = async (input) => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith("/messages"))
                return Response.json({ runs: [{ ...run, messages: [] }] });
            if (path.endsWith("/stream"))
                return new Response(`event: run.finished\ndata: ${JSON.stringify(event)}\n\n`);
            return Response.json({
                events: [
                    event,
                    {
                        type: "run.boundary",
                        payload: {
                            finishedRun: run,
                            startedRun: {
                                id: "next",
                                status: "running",
                                speed: { ...speed, outcome: "adjusted" },
                            },
                        },
                    },
                ],
            });
        };
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });

        expect((await client.getMessages("agent")).runs[0]).toEqual({
            id: "run",
            status: "completed",
            messages: [],
        });
        const [pulled, boundary] = (await client.getEvents()).events;
        expect(pulled?.type === "run.finished" && pulled.payload.run.speed).toBeUndefined();
        expect(
            boundary?.type === "run.boundary" && boundary.payload.finishedRun.speed,
        ).toBeUndefined();
        expect(
            boundary?.type === "run.boundary" && boundary.payload.startedRun.speed,
        ).toBeUndefined();
        const frames = [];
        for await (const frame of client.streamEvents()) frames.push(frame);
        expect(frames[0]).toMatchObject({
            kind: "event",
            event: { type: "run.finished", payload: { run: { id: "run", status: "completed" } } },
        });
        expect(
            frames[0]?.kind === "event" &&
                frames[0].event.type === "run.finished" &&
                frames[0].event.payload.run.speed,
        ).toBeUndefined();
    });

    it("keeps each stable route preference separate and distinguishes Auto from a clear", () => {
        const key = speedPreferenceKey("codex-cli", "work:α", "openai/model");
        expect(key).toBe(
            "speed.preference.v1.0f8a6f6d532370083d36b28d4e07c72302742b305599d653953dadc08b3fa1c6",
        );
        expect(Value.Check(userSettingKeySchema, key)).toBe(true);
        expect(speedPreferenceKey("native", "work:α", "openai/model")).not.toBe(key);
        expect(speedPreferenceKey("codex-cli", "personal", "openai/model")).not.toBe(key);
        expect(speedPreferenceKey("codex-cli", "work:α", "openai/other")).not.toBe(key);
        expect(Value.Check(speedPreferenceSchema, { serviceTier: null })).toBe(true);
        expect(Value.Check(speedPreferenceSchema, null)).toBe(false);
        expect(
            Value.Check(speedPreferenceSchema, { serviceTier: "priority", speedOfferId: "offer" }),
        ).toBe(false);
    });
});
