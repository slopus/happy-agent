import { FormatRegistry, Kind, type Static, Type, TypeRegistry } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { Nullable } from "./common.js";

export const speedTierIdSchema = Type.String({ minLength: 1, maxLength: 64 });
export const speedOfferIdSchema = Type.String({ minLength: 1, maxLength: 128 });

const speedBillingTimestampSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const knownSpeedBillingBasis = [
    Type.Literal("plan_allowance"),
    Type.Literal("credits"),
    Type.Literal("api_tokens"),
];
const speedBillingMultiplierSchema = Type.Number({ exclusiveMinimum: 0 });

const billingSourceUrlFormat = "happy-agent-billing-source-url";
FormatRegistry.Set(billingSourceUrlFormat, (value) => {
    if (!value.toLowerCase().startsWith("https://")) return false;
    try {
        const url = new URL(value);
        return url.protocol === "https:" && url.username === "" && url.password === "";
    } catch {
        return false;
    }
});

const speedBillingSourceFields = {
    promotion: Type.Optional(
        Type.Object({
            label: Type.String({ minLength: 1, maxLength: 256 }),
            endsAt: speedBillingTimestampSchema,
        }),
    ),
    sourceUrl: Type.Optional(Type.String({ maxLength: 2048, format: billingSourceUrlFormat })),
};

const speedBillingShape = Type.Union([
    Type.Object({
        ...speedBillingSourceFields,
        status: Type.Union([
            Type.Literal("standard_rate"),
            Type.Literal("additional_usage"),
            Type.Literal("unknown"),
        ]),
        basis: Type.Union([...knownSpeedBillingBasis, Type.Literal("unknown")]),
        multiplier: Type.Optional(speedBillingMultiplierSchema),
        validUntil: Type.Optional(speedBillingTimestampSchema),
        offerId: Type.Optional(Type.Never()),
    }),
    Type.Object({
        ...speedBillingSourceFields,
        status: Type.Literal("additional_usage"),
        basis: Type.Union(knownSpeedBillingBasis),
        multiplier: speedBillingMultiplierSchema,
        validUntil: speedBillingTimestampSchema,
        /** An offer to disclose to the person, not proof of consent. */
        offerId: speedOfferIdSchema,
    }),
]);
const billingKind = "HappyAgent.SpeedBilling";
TypeRegistry.Set(
    billingKind,
    (_schema, value) =>
        Value.Check(speedBillingShape, value) &&
        (value.status !== "standard_rate" ||
            value.multiplier === undefined ||
            value.multiplier <= 1) &&
        (value.promotion === undefined ||
            (value.validUntil !== undefined && value.validUntil <= value.promotion.endsAt)),
);

/** Route-specific consumption relative to Standard. Standard rate can still consume credits. */
export const speedBillingSchema = Type.Unsafe<Static<typeof speedBillingShape>>({
    ...speedBillingShape,
    [Kind]: billingKind,
});
export type SpeedBilling = Static<typeof speedBillingSchema>;

const speedChangeSchema = Type.Union([Type.Literal("same_session"), Type.Literal("new_session")]);

export const autoServiceTierSpeedSchema = Type.Object({
    kind: Type.Literal("auto"),
    change: speedChangeSchema,
    billing: Type.Intersect([
        speedBillingSchema,
        Type.Object({
            status: Type.Union([Type.Literal("standard_rate"), Type.Literal("unknown")]),
        }),
    ]),
});

export const explicitServiceTierSpeedSchema = Type.Object({
    kind: Type.Union([Type.Literal("standard"), Type.Literal("fast"), Type.Literal("ultrafast")]),
    change: speedChangeSchema,
    billing: speedBillingSchema,
});

/** Explicit speed or Auto details supplied by a route-specific catalog menu. */
export const serviceTierSpeedSchema = Type.Union([
    autoServiceTierSpeedSchema,
    explicitServiceTierSpeedSchema,
]);
export type ServiceTierSpeed = Static<typeof serviceTierSpeedSchema>;

const runSpeedReasonSchema = Type.String({
    minLength: 1,
    maxLength: 128,
    pattern: "^[a-z][a-z0-9_]*$",
});
const runSpeedFields = {
    requestedTier: Type.Optional(Nullable(speedTierIdSchema)),
    resolvedTier: Type.Optional(Nullable(speedTierIdSchema)),
};
const unresolvedRunSpeedFields = {
    ...runSpeedFields,
    effectiveTier: Type.Null(),
    evidence: Type.Union([
        Type.Literal("provider_reported"),
        Type.Literal("harness_acknowledged"),
        Type.Literal("unavailable"),
    ]),
};

const runSpeedShape = Type.Union([
    Type.Object({
        requestedTier: Nullable(speedTierIdSchema),
        resolvedTier: speedTierIdSchema,
        effectiveTier: speedTierIdSchema,
        evidence: Type.Literal("provider_reported"),
        outcome: Type.Literal("confirmed"),
        reason: Type.Optional(Type.Never()),
    }),
    Type.Object({
        ...runSpeedFields,
        effectiveTier: speedTierIdSchema,
        evidence: Type.Literal("provider_reported"),
        outcome: Type.Literal("adjusted"),
        reason: runSpeedReasonSchema,
    }),
    Type.Object({
        ...unresolvedRunSpeedFields,
        outcome: Type.Literal("adjusted"),
        reason: runSpeedReasonSchema,
    }),
    Type.Object({
        ...unresolvedRunSpeedFields,
        outcome: Type.Union([
            Type.Literal("unconfirmed"),
            Type.Literal("blocked"),
            Type.Literal("mixed"),
        ]),
        reason: Type.Optional(runSpeedReasonSchema),
    }),
]);
const runSpeedKind = "HappyAgent.RunSpeed";
TypeRegistry.Set(runSpeedKind, (_schema, value) => {
    if (!Value.Check(runSpeedShape, value)) return false;
    if (value.outcome === "confirmed") {
        return (
            value.effectiveTier === value.resolvedTier &&
            (value.requestedTier === null || value.requestedTier === value.resolvedTier)
        );
    }
    // An explicit tier substituted before submission is a known adjustment even if the
    // provider has given no final evidence. Auto can resolve any submitted tier.
    return (
        value.outcome !== "unconfirmed" ||
        typeof value.requestedTier !== "string" ||
        typeof value.resolvedTier !== "string" ||
        value.requestedTier === value.resolvedTier
    );
});

/** Bounded run-level evidence. A harness acknowledgement cannot confirm an effective tier. */
export const runSpeedSchema = Type.Unsafe<Static<typeof runSpeedShape>>({
    ...runSpeedShape,
    [Kind]: runSpeedKind,
});
export type RunSpeed = Static<typeof runSpeedSchema>;
