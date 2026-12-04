import { Kind, type Static, Type, TypeRegistry } from "@sinclair/typebox";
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

const speedBillingSourceFields = {
    promotion: Type.Optional(
        Type.Object({
            label: Type.String({ minLength: 1, maxLength: 256 }),
            endsAt: speedBillingTimestampSchema,
        }),
    ),
    sourceUrl: Type.Optional(
        Type.String({
            maxLength: 2048,
            pattern: String.raw`^https://[^/?#@\\\s]+(?:[/?#][^\s]*)?$`,
        }),
    ),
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
        (value.promotion === undefined ||
            (value.validUntil !== undefined && value.validUntil <= value.promotion.endsAt)),
);

/** Route-specific consumption relative to Standard. Standard rate can still consume credits. */
export const speedBillingSchema = Type.Unsafe<Static<typeof speedBillingShape>>({
    ...speedBillingShape,
    [Kind]: billingKind,
});
export type SpeedBilling = Static<typeof speedBillingSchema>;

/** Optional speed details supplied by a route-specific catalog menu. */
export const serviceTierSpeedSchema = Type.Object({
    kind: Type.Union([
        Type.Literal("auto"),
        Type.Literal("standard"),
        Type.Literal("fast"),
        Type.Literal("ultrafast"),
    ]),
    change: Type.Union([Type.Literal("same_session"), Type.Literal("new_session")]),
    billing: speedBillingSchema,
});
export type ServiceTierSpeed = Static<typeof serviceTierSpeedSchema>;

const runSpeedFields = {
    requestedTier: Type.Optional(Nullable(speedTierIdSchema)),
    resolvedTier: Type.Optional(Nullable(speedTierIdSchema)),
    reason: Type.Optional(
        Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-z][a-z0-9_]*$" }),
    ),
};

const runSpeedShape = Type.Union([
    Type.Object({
        ...runSpeedFields,
        resolvedTier: speedTierIdSchema,
        effectiveTier: speedTierIdSchema,
        evidence: Type.Literal("provider_reported"),
        outcome: Type.Literal("confirmed"),
    }),
    Type.Object({
        ...runSpeedFields,
        effectiveTier: speedTierIdSchema,
        evidence: Type.Literal("provider_reported"),
        outcome: Type.Literal("adjusted"),
    }),
    Type.Object({
        ...runSpeedFields,
        effectiveTier: Type.Null(),
        evidence: Type.Union([
            Type.Literal("provider_reported"),
            Type.Literal("harness_acknowledged"),
            Type.Literal("unavailable"),
        ]),
        outcome: Type.Union([
            Type.Literal("unconfirmed"),
            Type.Literal("adjusted"),
            Type.Literal("blocked"),
            Type.Literal("mixed"),
        ]),
    }),
]);
const runSpeedKind = "HappyAgent.RunSpeed";
TypeRegistry.Set(
    runSpeedKind,
    (_schema, value) =>
        Value.Check(runSpeedShape, value) &&
        (value.outcome !== "confirmed" || value.effectiveTier === value.resolvedTier),
);

/** Bounded run-level evidence. A harness acknowledgement cannot confirm an effective tier. */
export const runSpeedSchema = Type.Unsafe<Static<typeof runSpeedShape>>({
    ...runSpeedShape,
    [Kind]: runSpeedKind,
});
export type RunSpeed = Static<typeof runSpeedSchema>;
