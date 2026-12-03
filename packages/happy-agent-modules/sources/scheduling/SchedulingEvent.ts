import { Type, type Static } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";

import {
    MAX_SCHEDULING_TIMESTAMP,
    schedulingAgentIdSchema,
    schedulingEventIdSchema,
    schedulingSuspendedRecordSchema,
    schedulingTimerSchema,
    schedulingWaitRecordSchema,
    schedulingWaitingRecordSchema,
    schedulingWaitResultSchema,
    schedulingWaitIntervalSchema,
} from "./Scheduling.js";

const eventEnvelope = {
    eventId: schedulingEventIdSchema,
    at: Type.Integer({ minimum: 0, maximum: MAX_SCHEDULING_TIMESTAMP }),
    agentId: schedulingAgentIdSchema,
};

/**
 * Everything scheduling does to a durable record, as one stream. Firing belongs to the module
 * itself, so a timer firing is announced here alongside its setting and cancellation rather than
 * being reported back to the module by a host.
 */
export const schedulingEventSchema = Type.Union([
    Type.Object(
        {
            ...eventEnvelope,
            type: Type.Literal("wait_started"),
            wait: schedulingWaitRecordSchema,
            activeWait: Type.Optional(Type.Union([schedulingWaitIntervalSchema, Type.Null()])),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...eventEnvelope,
            type: Type.Literal("wait_suspended"),
            wait: schedulingSuspendedRecordSchema,
            activeWait: Type.Optional(Type.Union([schedulingWaitIntervalSchema, Type.Null()])),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...eventEnvelope,
            type: Type.Literal("wait_resumed"),
            wait: schedulingWaitingRecordSchema,
            activeWait: Type.Optional(Type.Union([schedulingWaitIntervalSchema, Type.Null()])),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...eventEnvelope,
            type: Type.Literal("wait_finished"),
            wait: schedulingWaitRecordSchema,
            result: schedulingWaitResultSchema,
            activeWait: Type.Optional(Type.Union([schedulingWaitIntervalSchema, Type.Null()])),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...eventEnvelope,
            type: Type.Literal("timer_set"),
            timer: schedulingTimerSchema,
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...eventEnvelope,
            type: Type.Literal("timer_cancelled"),
            timer: schedulingTimerSchema,
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...eventEnvelope,
            type: Type.Literal("timer_fired"),
            /** The timer after it fired: `fired`, or still `pending` at its next due time. */
            timer: schedulingTimerSchema,
        },
        { additionalProperties: false },
    ),
]);

export type SchedulingEvent = Static<typeof schedulingEventSchema>;

const opaqueContextSchema = Type.Unsafe<Context>(Type.Object({}, { additionalProperties: true }));

/**
 * One subscriber to the stream above. Subscriptions are taken after construction through
 * `SchedulingModule.onEventTransactional` and `SchedulingModule.onEvent`, each of which returns
 * the function that ends the subscription.
 */
export const schedulingEventListenerSchema = Type.Function(
    [opaqueContextSchema, schedulingEventSchema],
    Type.Union([Type.Void(), Type.Promise(Type.Void())]),
);

export type SchedulingEventListener = Static<typeof schedulingEventListenerSchema>;

/** Ends a subscription. Calling it more than once does nothing further. */
export type SchedulingUnsubscribe = () => void;
