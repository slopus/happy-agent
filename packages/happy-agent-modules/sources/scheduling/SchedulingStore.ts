import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";

import {
    MAX_SCHEDULING_TIMERS_PER_AGENT,
    schedulingAgentIdSchema,
    schedulingTimerIdSchema,
    schedulingTimerSchema,
    schedulingTimestampSchema,
    schedulingWaitIdSchema,
    schedulingWaitRecordSchema,
    schedulingWaitResultSchema,
    schedulingWaitingRecordSchema,
    type SchedulingTimer,
    type SchedulingWaitRecord,
    type SchedulingWaitResult,
} from "./Scheduling.js";

export const schedulingContextSchema = Type.Unsafe<Context>(
    Type.Object({}, { additionalProperties: true }),
);

const voidPromiseSchema = Type.Promise(Type.Void());

/** How many pending timers one recovery pass arms, so a large catalog cannot flood startup. */
export const MAX_SCHEDULING_RECOVERY_BATCH = 1_000;

export const schedulingPendingQuerySchema = Type.Object(
    {
        limit: Type.Integer({ minimum: 1, maximum: MAX_SCHEDULING_RECOVERY_BATCH }),
        /** The last timer of the previous page; pages run in due time, then ID, order. */
        after: Type.Optional(
            Type.Object(
                { dueAt: schedulingTimestampSchema, id: schedulingTimerIdSchema },
                { additionalProperties: false },
            ),
        ),
    },
    { additionalProperties: false },
);

export const schedulingStoreSchema = Type.Object(
    {
        readWait: Type.Function(
            [schedulingContextSchema, schedulingAgentIdSchema, schedulingWaitIdSchema],
            Type.Promise(Type.Union([schedulingWaitRecordSchema, Type.Undefined()])),
        ),
        writeWait: Type.Function(
            [schedulingContextSchema, schedulingWaitRecordSchema],
            voidPromiseSchema,
        ),
        readActiveWait: Type.Function(
            [schedulingContextSchema, schedulingAgentIdSchema],
            Type.Promise(Type.Union([schedulingWaitingRecordSchema, Type.Undefined()])),
        ),
        listWaitingAgents: Type.Function(
            [schedulingContextSchema],
            Type.Promise(Type.Array(schedulingAgentIdSchema)),
        ),
        readTimer: Type.Function(
            [schedulingContextSchema, schedulingTimerIdSchema],
            Type.Promise(Type.Union([schedulingTimerSchema, Type.Undefined()])),
        ),
        writeTimer: Type.Function(
            [schedulingContextSchema, schedulingTimerSchema],
            voidPromiseSchema,
        ),
        /** One agent's pending timers, soonest first. */
        listAgentTimers: Type.Function(
            [schedulingContextSchema, schedulingAgentIdSchema],
            Type.Promise(Type.Array(schedulingTimerSchema)),
        ),
        listPendingTimers: Type.Function(
            [schedulingContextSchema, schedulingPendingQuerySchema],
            Type.Promise(
                Type.Array(schedulingTimerSchema, { maxItems: MAX_SCHEDULING_RECOVERY_BATCH }),
            ),
        ),
        /** Forget one agent's fired and cancelled timers that were last due before a moment. */
        deleteSettledTimers: Type.Function(
            [schedulingContextSchema, schedulingAgentIdSchema, schedulingTimestampSchema],
            voidPromiseSchema,
        ),
        deleteAgentTimers: Type.Function(
            [schedulingContextSchema, schedulingAgentIdSchema],
            voidPromiseSchema,
        ),
    },
    { additionalProperties: false },
);

export type SchedulingStore = Static<typeof schedulingStoreSchema>;
export type SchedulingPendingQuery = Static<typeof schedulingPendingQuerySchema>;

export function assertSchedulingStore(value: unknown): asserts value is SchedulingStore {
    if (!Value.Check(schedulingStoreSchema, value)) {
        throw new Error("Scheduling module received an invalid internal storage adapter.");
    }
}
export function assertSchedulingWaitRecord(value: unknown): asserts value is SchedulingWaitRecord {
    if (!Value.Check(schedulingWaitRecordSchema, value)) {
        throw new Error("Scheduling store returned an invalid durable wait.");
    }
    const record = value as SchedulingWaitRecord;
    if (record.createdAt > record.updatedAt || record.startedAt < record.createdAt) {
        throw new Error("Scheduling durable wait has invalid timestamp ordering.");
    }
    if (record.startedAt > record.dueAt) {
        throw new Error("Scheduling durable wait starts after its due time.");
    }
    if (record.status === "waiting" || record.status === "suspended") {
        if ("finishedAt" in record || "elapsedMs" in record) {
            throw new Error("Unsettled durable wait has terminal fields.");
        }
    } else if (
        record.finishedAt < record.startedAt ||
        record.finishedAt < record.createdAt ||
        record.elapsedMs !== record.finishedAt - record.startedAt ||
        (record.status === "elapsed" && record.finishedAt < record.dueAt)
    ) {
        throw new Error("Scheduling durable wait has an untruthful elapsed duration.");
    }
}

export function assertSchedulingTimer(value: unknown): asserts value is SchedulingTimer {
    if (!Value.Check(schedulingTimerSchema, value)) {
        throw new Error("Scheduling store returned an invalid timer.");
    }
    const timer = value as SchedulingTimer;
    if (timer.createdAt > timer.updatedAt || timer.dueAt < timer.createdAt) {
        throw new Error("Timer has invalid timestamp ordering.");
    }
    if (timer.status === "fired" && (timer.repeats || timer.lastFiredAt === undefined)) {
        throw new Error("Only a one-shot timer can have fired, and it records when.");
    }
    if (timer.lastFiredAt !== undefined && timer.lastFiredAt < timer.createdAt) {
        throw new Error("Timer fired before it was set.");
    }
}

/** The pending timers of one agent: its own, pending, and no more than an agent may hold. */
export function assertSchedulingPendingTimers(
    agentId: string,
    value: readonly unknown[],
): asserts value is readonly SchedulingTimer[] {
    if (value.length > MAX_SCHEDULING_TIMERS_PER_AGENT) {
        throw new Error("Scheduling returned more pending timers than an agent may hold.");
    }
    for (const timer of value) {
        assertSchedulingTimer(timer);
        if (timer.agentId !== agentId || timer.status !== "pending") {
            throw new Error("Scheduling returned a timer that is not this agent's pending timer.");
        }
    }
}

export function assertSchedulingWaitResult(value: unknown): asserts value is SchedulingWaitResult {
    if (!Value.Check(schedulingWaitResultSchema, value)) {
        throw new Error("Scheduling produced an invalid wait result.");
    }
    const result = value as SchedulingWaitResult;
    if (
        result.endedAt < result.startedAt ||
        result.elapsedMs !== result.endedAt - result.startedAt
    ) {
        throw new Error("Scheduling produced an untruthful elapsed duration.");
    }
    if (result.outcome === "elapsed" && result.endedAt < result.dueAt) {
        throw new Error("An elapsed wait ended before its requested due time.");
    }
}
