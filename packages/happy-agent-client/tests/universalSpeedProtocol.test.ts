import { TypeCompiler } from "@sinclair/typebox/compiler";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
    HappyAgentClient,
    healthResponseSchema,
    modelDefinitionSchema,
    providerConfigSchema,
    providerModelReferenceSchema,
    routeServiceTierOptionSchema,
    runSpeedSchema,
    sendMessageModeSchema,
    speedBillingSchema,
    speedPreferenceKey,
    speedPreferenceSchema,
    userSettingKeySchema,
    type HealthResponse,
    type HistoryRun,
    type ModelDefinition,
    type ProviderModelReference,
    type RunSpeed,
    type SendMessageMode,
    type ServiceTierOption,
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

function expectDecoding(schema: TSchema, value: unknown, valid: boolean): void {
    expect(Value.Check(schema, value)).toBe(valid);
    expect(TypeCompiler.Compile(schema).Check(value)).toBe(valid);
    if (valid) {
        expect(Value.Decode(schema, value)).toEqual(value);
    } else {
        expect(() => Value.Decode(schema, value)).toThrow();
    }
}

describe("Universal Speed protocol", () => {
    it("keeps route options assignable to the legacy generic menu types", () => {
        expectTypeOf<
            NonNullable<ProviderModelReference["serviceTierOptions"]>[number]
        >().toExtend<ServiceTierOption>();
        expectTypeOf<ProviderModelReference["serviceTierOptions"]>().toExtend<
            ModelDefinition["serviceTierOptions"]
        >();
    });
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

    it.each([
        ["https://example.test/cost", true],
        ["https://example.test:8443/cost", true],
        ["https://[2001:db8::1]:8443/cost", true],
        ["https://example.test:invalid", false],
        ["https://example.test:65536", false],
        ["https://name:secret@example.test/cost", false],
        ["https://name@example.test/cost", false],
        ["http://example.test/cost", false],
        ["https:example.test/cost", false],
        ["//example.test/cost", false],
    ])(
        "checks the same public HTTPS source in every TypeBox entry point (%s)",
        (sourceUrl, valid) => {
            expectDecoding(speedBillingSchema, { ...paidBilling, sourceUrl }, valid);
        },
    );

    it("binds Auto to a null option without a paid offer in route and pool catalog entries", async () => {
        const auto = {
            id: null,
            label: "Auto",
            speed: {
                kind: "auto",
                change: "same_session",
                billing: { status: "standard_rate", basis: "credits" },
            },
        };
        const legacyAuto = { id: null, label: "Auto" };
        const explicit = routeOption(paidBilling);
        const autoWithId = { ...auto, id: "priority" };
        const autoWithOffer = { ...auto, speed: { ...auto.speed, billing: paidBilling } };
        const autoWithIncreasedUsage = {
            ...auto,
            speed: { ...auto.speed, billing: { ...auto.speed.billing, multiplier: 4 } },
        };
        const invalidOptions = [autoWithId, autoWithOffer, autoWithIncreasedUsage];
        for (const kind of ["standard", "fast", "ultrafast"]) {
            const speed = { ...explicit.speed, kind };
            expectDecoding(routeServiceTierOptionSchema, { ...explicit, speed }, true);
            expectDecoding(routeServiceTierOptionSchema, { ...explicit, id: null, speed }, false);
        }
        for (const option of [legacyAuto, genericOption, auto]) {
            expectDecoding(routeServiceTierOptionSchema, option, true);
        }
        for (const option of [...invalidOptions, { ...explicit, id: null }]) {
            expectDecoding(routeServiceTierOptionSchema, option, false);
        }

        const member = {
            enabled: true,
            type: "codex",
            models: [
                {
                    id: "model",
                    enabled: true,
                    serviceTiers: ["priority"],
                    serviceTierOptions: [explicit, ...invalidOptions, { ...explicit, id: null }],
                },
            ],
        };
        const pool = {
            enabled: true,
            type: "smart",
            pool: { strategy: "round_robin", members: ["work"] },
            models: [
                { id: "model", enabled: true, serviceTierOptions: [auto, ...invalidOptions] },
                { id: "legacy", enabled: true, serviceTierOptions: [legacyAuto, genericOption] },
            ],
        };
        expect(Value.Check(providerModelReferenceSchema, member.models[0])).toBe(false);
        expect(Value.Check(providerConfigSchema, pool)).toBe(false);
        const fetch: typeof globalThis.fetch = async () =>
            Response.json({ config: { models: {}, providers: { work: member, pool } } });
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });
        const now = vi.spyOn(Date, "now").mockReturnValue(1500);
        try {
            const { config } = await client.getConfig();
            expect(config.providers["work"]?.models[0]?.serviceTierOptions).toEqual([explicit]);
            expect(config.providers["pool"]?.models[0]?.serviceTierOptions).toEqual([auto]);
            expect(config.providers["pool"]?.models[1]?.serviceTierOptions).toEqual([
                legacyAuto,
                genericOption,
            ]);
            expectDecoding(providerConfigSchema, config.providers["pool"], true);
        } finally {
            now.mockRestore();
        }
    });

    it("keeps advertised Codex Standard distinct from Auto in the catalog and on send", async () => {
        const auto = { id: null, label: "Auto" };
        const standard = {
            id: "default",
            label: "Standard",
            speed: {
                kind: "standard",
                change: "same_session",
                billing: { status: "standard_rate", basis: "plan_allowance" },
            },
        };
        const sent: unknown[] = [];
        const fetch: typeof globalThis.fetch = async (_input, init) => {
            if (init?.method === "POST") {
                sent.push(JSON.parse(String(init.body)));
                return Response.json({});
            }
            return Response.json({
                config: {
                    models: { [mode.modelId]: model },
                    providers: {
                        [mode.providerId]: {
                            models: [
                                {
                                    id: mode.modelId,
                                    serviceTiers: ["default"],
                                    serviceTierOptions: [auto, standard],
                                },
                                {
                                    id: "unsupported",
                                    serviceTiers: [],
                                    serviceTierOptions: [auto, standard],
                                },
                                { id: "legacy", serviceTierOptions: [auto] },
                            ],
                        },
                    },
                },
            });
        };
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });

        expectDecoding(routeServiceTierOptionSchema, standard, true);
        expectDecoding(routeServiceTierOptionSchema, { ...standard, id: null }, false);
        for (const { config } of [await client.getConfig(), await client.getDesktopBootstrap()]) {
            const options = config.providers[mode.providerId]?.models;
            expect(options?.map((reference) => reference.serviceTierOptions)).toEqual([
                [auto, standard],
                [auto],
                [auto],
            ]);
        }

        const text = "Continue";
        await client.sendMessage("agent", { text, mode: { ...mode, serviceTier: standard.id } });
        await client.sendMessage("agent", { text, mode: { ...mode, serviceTier: auto.id } });
        expect(sent).toEqual([
            { text, mode: { ...mode, serviceTier: "default" } },
            { text, mode: { ...mode, serviceTier: null } },
        ]);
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

    it("checks explicit enhanced choices against the route's override or shared model tiers", async () => {
        const priority = routeOption(paidBilling);
        const other = {
            ...priority,
            id: "other",
            speed: { ...priority.speed, billing: { ...paidBilling, offerId: "other-offer" } },
        };
        const auto = {
            id: null,
            label: "Auto",
            speed: {
                kind: "auto",
                change: "same_session",
                billing: { status: "unknown", basis: "unknown" },
            },
        };
        const menu = [auto, priority, other, genericOption];
        const shared = { id: "shared", enabled: true, serviceTierOptions: menu };
        const provider = (...models: object[]) => ({ enabled: true, type: "codex", models });
        const config = {
            models: { shared: model },
            providers: {
                inherited: provider(shared),
                disabledTiers: provider({ ...shared, serviceTiers: [] }),
                override: provider({ ...shared, serviceTiers: ["other"] }),
                missing: provider(
                    { ...shared, id: "unknown-model" },
                    { ...shared, id: "explicit-only", serviceTiers: ["other"] },
                ),
                malformed: provider({ ...shared, serviceTiers: "priority" }),
                pool: {
                    ...provider(
                        { ...shared, serviceTiers: [] },
                        { ...shared, serviceTierOptions: undefined },
                    ),
                    type: "smart",
                    pool: { strategy: "round_robin", members: ["override", "inherited"] },
                },
            },
        };
        const fetch: typeof globalThis.fetch = async () => Response.json({ config });
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });
        const now = vi.spyOn(Date, "now").mockReturnValue(1500);
        try {
            const { config: catalog } = await client.getConfig();
            const references = (id: string) => catalog.providers[id]?.models;
            expect(catalog.models["shared"]).toEqual(model);
            expect(references("inherited")?.[0]?.serviceTierOptions).toEqual([
                auto,
                priority,
                genericOption,
            ]);
            expect(references("inherited")?.[0]?.serviceTiers).toBeUndefined();
            expect(references("disabledTiers")?.[0]?.serviceTierOptions).toEqual([
                auto,
                genericOption,
            ]);
            expect(references("disabledTiers")?.[0]?.serviceTiers).toEqual([]);
            expect(references("override")?.[0]?.serviceTierOptions).toEqual([
                auto,
                other,
                genericOption,
            ]);
            expect(references("missing")?.[0]?.serviceTierOptions).toEqual([auto, genericOption]);
            expect(references("missing")?.[1]?.serviceTierOptions).toEqual([
                auto,
                other,
                genericOption,
            ]);
            expect(references("malformed")?.[0]?.serviceTierOptions).toEqual([auto, genericOption]);
            expect(references("pool")?.[0]?.serviceTierOptions).toEqual([auto, genericOption]);
            expect(references("pool")?.[1]?.serviceTierOptions).toBeUndefined();
        } finally {
            now.mockRestore();
        }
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
                                genericOption,
                            ],
                        },
                        malformed: { ...model, serviceTierOptions: ["unexpected", genericOption] },
                        malformedMenu: {
                            ...model,
                            serviceTierOptions: { ...routeOption(paidBilling), offerId: "leaked" },
                        },
                    },
                    providers: {
                        work: {
                            models: [
                                {
                                    id: "valid",
                                    serviceTiers: ["priority"],
                                    serviceTierOptions: [routeOption(paidBilling)],
                                },
                                {
                                    id: "missing",
                                    serviceTiers: ["priority"],
                                    serviceTierOptions: [routeOption(promotedBilling)],
                                },
                                {
                                    id: "overrun",
                                    serviceTiers: ["priority"],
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
                                    serviceTiers: ["priority"],
                                    serviceTierOptions: [
                                        routeOption({ ...paidBilling, validUntil: 1500 }),
                                    ],
                                },
                                {
                                    id: "malformed-menu",
                                    serviceTierOptions: routeOption(paidBilling),
                                },
                                { id: "legacy-null", serviceTierOptions: null },
                                { id: "empty-menu", serviceTierOptions: [] },
                                { id: "absent-menu" },
                            ],
                        },
                    },
                },
            });
        const client = new HappyAgentClient({ endpoint: "http://agent.local", token: "t", fetch });

        try {
            for (const { config } of [
                await client.getConfig(),
                await client.getDesktopBootstrap(),
            ]) {
                expect(config.models["shared"]?.serviceTierOptions).toEqual([genericOption]);
                expect(config.models["malformed"]?.serviceTierOptions).toEqual([genericOption]);
                expect(config.models["malformedMenu"]?.serviceTierOptions).toBeUndefined();
                expect(
                    config.providers["work"]?.models.map(
                        ({ serviceTierOptions }) => serviceTierOptions,
                    ),
                ).toEqual([
                    [routeOption(paidBilling)],
                    [],
                    [],
                    [genericOption],
                    undefined,
                    undefined,
                    [],
                    undefined,
                ]);
            }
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
            requestedTier: "priority",
            resolvedTier: "priority",
            effectiveTier: "default",
            evidence: "provider_reported",
            outcome: "confirmed",
        };
        expect(Value.Check(runSpeedSchema, speed)).toBe(false);
        expect(Value.Check(runSpeedSchema, { ...speed, effectiveTier: "priority" })).toBe(true);
        const adjusted = {
            ...speed,
            outcome: "adjusted",
            reason: "provider_reported_different_tier",
        };
        expect(Value.Check(runSpeedSchema, adjusted)).toBe(true);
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
                                speed: adjusted,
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

    it.each([
        ["explicit match", "fast", "fast", "fast", "confirmed", undefined, true],
        ["Auto match", null, "fast", "fast", "confirmed", undefined, true],
        ["unobserved selection", undefined, "fast", "fast", "confirmed", undefined, false],
        ["Auto without submitted tier", null, null, "fast", "confirmed", undefined, false],
        [
            "mismatched explicit request",
            "fast",
            "standard",
            "standard",
            "confirmed",
            undefined,
            false,
        ],
        [
            "confirmed route adjustment",
            null,
            "standard",
            "standard",
            "confirmed",
            "route_changed",
            false,
        ],
        [
            "expired promotion",
            "fast",
            "standard",
            "standard",
            "adjusted",
            "promotion_expired",
            true,
        ],
        ["adjustment without reason", "fast", "standard", "standard", "adjusted", undefined, false],
        ["adjusted Auto route", null, "standard", "standard", "adjusted", "route_changed", true],
        ["concealed explicit fallback", "fast", "standard", null, "unconfirmed", undefined, false],
        ["unconfirmed explicit match", "fast", "fast", null, "unconfirmed", undefined, true],
        ["unconfirmed Auto", null, "standard", null, "unconfirmed", undefined, true],
        ["unconfirmed adjustment", "fast", "standard", null, "adjusted", "promotion_expired", true],
        [
            "provider downgrade",
            "fast",
            "fast",
            "standard",
            "adjusted",
            "provider_reported_different_tier",
            true,
        ],
    ])(
        "agrees on run speed across TypeBox, history, events, and SSE (%s)",
        async (_label, requestedTier, resolvedTier, effectiveTier, outcome, reason, valid) => {
            const speed = {
                ...(requestedTier === undefined ? {} : { requestedTier }),
                resolvedTier,
                effectiveTier,
                outcome,
                evidence: effectiveTier === null ? "harness_acknowledged" : "provider_reported",
                ...(reason === undefined ? {} : { reason }),
            };
            expectDecoding(runSpeedSchema, speed, valid);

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
                return Response.json({ events: [event] });
            };
            const client = new HappyAgentClient({
                endpoint: "http://agent.local",
                token: "t",
                fetch,
            });
            const expected = valid ? speed : undefined;
            expect((await client.getMessages("agent")).runs[0]?.speed).toEqual(expected);
            const pulled = (await client.getEvents()).events[0];
            expect(pulled?.type === "run.finished" && pulled.payload.run.speed).toEqual(expected);
            const frames = [];
            for await (const frame of client.streamEvents()) frames.push(frame);
            const frame = frames[0];
            expect(
                frame?.kind === "event" &&
                    frame.event.type === "run.finished" &&
                    frame.event.payload.run.speed,
            ).toEqual(expected);
        },
    );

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
