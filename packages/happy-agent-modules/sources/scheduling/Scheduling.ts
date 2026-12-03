import { Type, type Static } from "@sinclair/typebox";

export const MAX_SCHEDULING_TIMESTAMP = 8_640_000_000_000_000;
export const MAX_SCHEDULING_DURATION_TEXT_LENGTH = 256;
/** How many timers one agent may have pending at once. */
export const MAX_SCHEDULING_TIMERS_PER_AGENT = 50;

/**
 * Scheduling identities are cuid2-shaped. A timer takes the identity of the durable tool call that
 * set it, so a call replayed after a crash finds the timer it already set.
 */
export const schedulingIdSchema = Type.String({
    minLength: 2,
    maxLength: 32,
    pattern: "^[a-z][a-z0-9]*$",
});
export const schedulingAgentIdSchema = schedulingIdSchema;
export const schedulingWaitIdSchema = schedulingIdSchema;
export const schedulingTimerIdSchema = schedulingIdSchema;
export const schedulingEventIdSchema = schedulingIdSchema;

export const schedulingTimestampSchema = Type.Integer({
    minimum: 0,
    maximum: MAX_SCHEDULING_TIMESTAMP,
});

/** The current scheduled interval exposed by the owning module. */
export const schedulingWaitIntervalSchema = Type.Object({
    startedAt: schedulingTimestampSchema,
    dueAt: schedulingTimestampSchema,
});
export type SchedulingWaitInterval = Static<typeof schedulingWaitIntervalSchema>;

const durationValueSchema = Type.Number({ minimum: 0, maximum: MAX_SCHEDULING_TIMESTAMP });
const durationTextSchema = Type.String({
    minLength: 1,
    maxLength: MAX_SCHEDULING_DURATION_TEXT_LENGTH,
});

/**
 * A duration is either human text the model can write directly — `90 seconds`, `1h 30m` — or the
 * discrete unit fields, of which at least one must be present.
 */
export const schedulingDurationSchema = Type.Union([
    durationTextSchema,
    Type.Object(
        {
            seconds: Type.Optional(durationValueSchema),
            minutes: Type.Optional(durationValueSchema),
            hours: Type.Optional(durationValueSchema),
            days: Type.Optional(durationValueSchema),
        },
        { additionalProperties: false, minProperties: 1 },
    ),
]);

/**
 * An instant is an ISO 8601 or RFC 2822 date, or a Unix timestamp in seconds or milliseconds.
 * Every accepted form normalizes to a bounded millisecond timestamp.
 */
export const schedulingInstantSchema = Type.Union([
    Type.String({ minLength: 1, maxLength: 128 }),
    Type.Number({ minimum: -MAX_SCHEDULING_TIMESTAMP, maximum: MAX_SCHEDULING_TIMESTAMP }),
]);

export const schedulingWaitKindSchema = Type.Union([
    Type.Literal("wait"),
    Type.Literal("wait_until"),
]);
export const schedulingWaitStatusSchema = Type.Union([
    Type.Literal("waiting"),
    Type.Literal("suspended"),
    Type.Literal("elapsed"),
    Type.Literal("interrupted"),
]);
export const schedulingWaitOutcomeSchema = Type.Union([
    Type.Literal("elapsed"),
    Type.Literal("interrupted"),
]);

export const schedulingWaitInputSchema = Type.Object(
    {
        id: Type.Optional(schedulingWaitIdSchema),
        duration: schedulingDurationSchema,
    },
    { additionalProperties: false },
);

export const schedulingWaitUntilInputSchema = Type.Object(
    {
        id: Type.Optional(schedulingWaitIdSchema),
        at: schedulingInstantSchema,
    },
    { additionalProperties: false },
);

/** Model schemas omit the record identity, which comes from the durable tool call. */
export const schedulingWaitToolInputSchema = Type.Omit(schedulingWaitInputSchema, ["id"]);
export const schedulingWaitUntilToolInputSchema = Type.Omit(schedulingWaitUntilInputSchema, ["id"]);

const waitRecordCommon = {
    id: schedulingWaitIdSchema,
    agentId: schedulingAgentIdSchema,
    kind: schedulingWaitKindSchema,
    dueAt: schedulingTimestampSchema,
    createdAt: schedulingTimestampSchema,
    updatedAt: schedulingTimestampSchema,
    startedAt: schedulingTimestampSchema,
};

export const schedulingWaitingRecordSchema = Type.Object(
    { ...waitRecordCommon, status: Type.Literal("waiting") },
    { additionalProperties: false },
);

/**
 * A wait an earlier process was holding when it stopped. Nothing holds it until its tool call
 * replays and resumes it, so it is never reported as the agent's active interval.
 */
export const schedulingSuspendedRecordSchema = Type.Object(
    { ...waitRecordCommon, status: Type.Literal("suspended") },
    { additionalProperties: false },
);

const terminalWaitRecordCommon = {
    ...waitRecordCommon,
    finishedAt: schedulingTimestampSchema,
    elapsedMs: Type.Integer({ minimum: 0, maximum: MAX_SCHEDULING_TIMESTAMP }),
};

export const schedulingElapsedRecordSchema = Type.Object(
    { ...terminalWaitRecordCommon, status: Type.Literal("elapsed") },
    { additionalProperties: false },
);
export const schedulingInterruptedRecordSchema = Type.Object(
    { ...terminalWaitRecordCommon, status: Type.Literal("interrupted") },
    { additionalProperties: false },
);
export const schedulingWaitRecordSchema = Type.Union([
    schedulingWaitingRecordSchema,
    schedulingSuspendedRecordSchema,
    schedulingElapsedRecordSchema,
    schedulingInterruptedRecordSchema,
]);

export const schedulingWaitResultSchema = Type.Object(
    {
        waitId: schedulingWaitIdSchema,
        agentId: schedulingAgentIdSchema,
        outcome: schedulingWaitOutcomeSchema,
        kind: schedulingWaitKindSchema,
        dueAt: schedulingTimestampSchema,
        startedAt: schedulingTimestampSchema,
        endedAt: schedulingTimestampSchema,
        elapsedMs: Type.Integer({ minimum: 0, maximum: MAX_SCHEDULING_TIMESTAMP }),
    },
    { additionalProperties: false },
);

/**
 * A timer is `pending` until it fires or is cancelled. A repeating timer stays `pending` and moves
 * its due time forward each time it fires; only a one-shot timer becomes `fired`.
 */
export const schedulingTimerStatusSchema = Type.Union([
    Type.Literal("pending"),
    Type.Literal("fired"),
    Type.Literal("cancelled"),
]);

export const schedulingTimerSchema = Type.Object(
    {
        id: schedulingTimerIdSchema,
        agentId: schedulingAgentIdSchema,
        /** How long after it is set, or after it last fired, the timer is due. */
        intervalMs: Type.Integer({ minimum: 0, maximum: MAX_SCHEDULING_TIMESTAMP }),
        repeats: Type.Boolean(),
        dueAt: schedulingTimestampSchema,
        status: schedulingTimerStatusSchema,
        createdAt: schedulingTimestampSchema,
        updatedAt: schedulingTimestampSchema,
        lastFiredAt: Type.Optional(schedulingTimestampSchema),
    },
    { additionalProperties: false },
);

export const schedulingTimerInputSchema = Type.Object(
    {
        id: Type.Optional(schedulingTimerIdSchema),
        in: schedulingDurationSchema,
        repeats: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
);

/** The model never supplies the timer identity, which comes from the durable tool call. */
export const schedulingTimerToolInputSchema = Type.Omit(schedulingTimerInputSchema, ["id"]);

export const schedulingCancelTimerInputSchema = Type.Object(
    { timerId: schedulingTimerIdSchema },
    { additionalProperties: false },
);

/**
 * A pending timer as its agent reads it: when it fires next, in the person's local time, and how
 * long that is from now.
 */
export const schedulingTimerViewSchema = Type.Object(
    {
        timerId: schedulingTimerIdSchema,
        nextAt: Type.String({ minLength: 1, maxLength: 128 }),
        nextIn: Type.String({ minLength: 1, maxLength: 64 }),
    },
    { additionalProperties: false },
);

export const schedulingTimerListEntrySchema = Type.Object(
    {
        timerId: schedulingTimerIdSchema,
        nextAt: Type.String({ minLength: 1, maxLength: 128 }),
        nextIn: Type.String({ minLength: 1, maxLength: 64 }),
        repeats: Type.Boolean(),
    },
    { additionalProperties: false },
);

export const schedulingTimerListSchema = Type.Array(schedulingTimerListEntrySchema, {
    maxItems: MAX_SCHEDULING_TIMERS_PER_AGENT,
});

/** What cancelling a timer found: whether it was still pending, and how it stands now. */
export const schedulingTimerCancellationSchema = Type.Object(
    {
        timerId: schedulingTimerIdSchema,
        status: schedulingTimerStatusSchema,
        cancelled: Type.Boolean(),
    },
    { additionalProperties: false },
);

export type SchedulingAgentId = Static<typeof schedulingAgentIdSchema>;
export type SchedulingWaitId = Static<typeof schedulingWaitIdSchema>;
export type SchedulingEventId = Static<typeof schedulingEventIdSchema>;
export type SchedulingDuration = Static<typeof schedulingDurationSchema>;
export type SchedulingInstant = Static<typeof schedulingInstantSchema>;
export type SchedulingWaitKind = Static<typeof schedulingWaitKindSchema>;
export type SchedulingWaitStatus = Static<typeof schedulingWaitStatusSchema>;
export type SchedulingWaitOutcome = Static<typeof schedulingWaitOutcomeSchema>;
export type SchedulingWaitInput = Static<typeof schedulingWaitInputSchema>;
export type SchedulingWaitToolInput = Static<typeof schedulingWaitToolInputSchema>;
export type SchedulingWaitUntilInput = Static<typeof schedulingWaitUntilInputSchema>;
export type SchedulingWaitUntilToolInput = Static<typeof schedulingWaitUntilToolInputSchema>;
export type SchedulingWaitRecord = Static<typeof schedulingWaitRecordSchema>;
export type SchedulingWaitingRecord = Static<typeof schedulingWaitingRecordSchema>;
export type SchedulingSuspendedRecord = Static<typeof schedulingSuspendedRecordSchema>;
export type SchedulingWaitResult = Static<typeof schedulingWaitResultSchema>;
export type SchedulingTimerId = Static<typeof schedulingTimerIdSchema>;
export type SchedulingTimerStatus = Static<typeof schedulingTimerStatusSchema>;
export type SchedulingTimer = Static<typeof schedulingTimerSchema>;
export type SchedulingTimerInput = Static<typeof schedulingTimerInputSchema>;
export type SchedulingTimerToolInput = Static<typeof schedulingTimerToolInputSchema>;
export type SchedulingCancelTimerInput = Static<typeof schedulingCancelTimerInputSchema>;
export type SchedulingTimerView = Static<typeof schedulingTimerViewSchema>;
export type SchedulingTimerListEntry = Static<typeof schedulingTimerListEntrySchema>;
export type SchedulingTimerList = Static<typeof schedulingTimerListSchema>;
export type SchedulingTimerCancellation = Static<typeof schedulingTimerCancellationSchema>;
