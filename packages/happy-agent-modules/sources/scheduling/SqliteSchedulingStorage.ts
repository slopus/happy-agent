import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentDatabase,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import { sql } from "drizzle-orm";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";

import {
    MAX_SCHEDULING_TIMERS_PER_AGENT,
    schedulingTimerSchema,
    schedulingWaitRecordSchema,
    schedulingWaitingRecordSchema,
    type SchedulingTimer,
    type SchedulingWaitRecord,
    type SchedulingWaitingRecord,
} from "./Scheduling.js";
import {
    schedulingPendingQuerySchema,
    type SchedulingPendingQuery,
    type SchedulingStore,
} from "./SchedulingStore.js";

/** Tables owned by SchedulingModule. Keys are intentionally append-only module migrations. */
export const schedulingMigrations: readonly AgentModuleMigration[] = [
    [
        "001-scheduling",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_scheduling_waits (
                    id TEXT PRIMARY KEY,
                    agent_id TEXT NOT NULL,
                    record_json TEXT NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_scheduling_waits_agent
                    ON happy_scheduling_waits(agent_id, id)`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_scheduling_schedules (
                    id TEXT PRIMARY KEY,
                    sender_agent_id TEXT NOT NULL,
                    target_agent_id TEXT NOT NULL,
                    due_at BIGINT NOT NULL,
                    status TEXT NOT NULL,
                    schedule_json TEXT NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_scheduling_schedules_sender
                    ON happy_scheduling_schedules(sender_agent_id, due_at, id)`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_scheduling_schedules_target
                    ON happy_scheduling_schedules(target_agent_id, due_at, id)`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_scheduling_receipts (
                    acting_agent_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    operation_id TEXT NOT NULL,
                    receipt_json TEXT NOT NULL,
                    PRIMARY KEY (acting_agent_id, kind, operation_id)
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_scheduling_proofs (
                    acting_agent_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    operation_id TEXT NOT NULL,
                    proof_json TEXT NOT NULL,
                    PRIMARY KEY (acting_agent_id, kind, operation_id)
                )`,
            );
        },
    ],
    [
        "002-remove-scheduling-idempotency",
        async (_ctx, database) => {
            await agentDatabaseRun(database, sql`DROP TABLE IF EXISTS happy_scheduling_receipts`);
            await agentDatabaseRun(database, sql`DROP TABLE IF EXISTS happy_scheduling_proofs`);
        },
    ],
    [
        "003-remove-scheduling-operation-state",
        async (_ctx, database) => {
            await agentDatabaseRun(database, sql`DROP TABLE IF EXISTS happy_scheduling_receipts`);
            await agentDatabaseRun(database, sql`DROP TABLE IF EXISTS happy_scheduling_proofs`);
        },
    ],
    [
        // Recovery reads the pending messages of every agent in due order, which the per-sender and
        // per-target indexes cannot serve.
        "004-scheduling-due-index",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_scheduling_schedules_due
                    ON happy_scheduling_schedules(status, due_at, id)`,
            );
        },
    ],
    [
        "005-scheduling-active-wait-index",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_scheduling_waits_active
                ON happy_scheduling_waits (
                    agent_id, json_extract(record_json, '$.status'),
                    json_extract(record_json, '$.dueAt'),
                    json_extract(record_json, '$.startedAt'), id
                )`,
            );
        },
    ],
    [
        // Scheduled messages gave way to timers an agent sets for itself. Messages still pending
        // are dropped with their table rather than turned into timers.
        "006-timers-replace-scheduled-messages",
        async (_ctx, database) => {
            await agentDatabaseRun(database, sql`DROP TABLE IF EXISTS happy_scheduling_schedules`);
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_scheduling_timers (
                    id TEXT PRIMARY KEY,
                    agent_id TEXT NOT NULL,
                    due_at BIGINT NOT NULL,
                    status TEXT NOT NULL,
                    timer_json TEXT NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_scheduling_timers_agent
                    ON happy_scheduling_timers(agent_id, status, due_at, id)`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_scheduling_timers_due
                    ON happy_scheduling_timers(status, due_at, id)`,
            );
        },
    ],
];

export function createSqliteSchedulingStorage<
    Database extends AgentDatabase = AgentDatabase,
>(): SchedulingStore {
    const dbFor = (ctx: Context): Database => ctx.db as Database;
    const readWait = async (
        ctx: Context,
        agentId: string,
        id: string,
    ): Promise<SchedulingWaitRecord | undefined> => {
        const rows = await agentDatabaseRows<WaitRow>(
            dbFor(ctx),
            sql`SELECT record_json FROM happy_scheduling_waits
                WHERE id = ${id} AND agent_id = ${agentId} LIMIT 1`,
        );
        if (rows[0] === undefined) return undefined;
        const wait = parse(rows[0].record_json, "wait");
        if (!Value.Check(schedulingWaitRecordSchema, wait)) {
            throw new Error("Scheduling database returned an invalid durable wait.");
        }
        return wait as SchedulingWaitRecord;
    };
    const writeWait = async (ctx: Context, wait: SchedulingWaitRecord): Promise<void> => {
        await agentDatabaseRun(
            dbFor(ctx),
            sql`INSERT INTO happy_scheduling_waits (id, agent_id, record_json)
                VALUES (${wait.id}, ${wait.agentId}, ${JSON.stringify(wait)})
                ON CONFLICT(id) DO UPDATE SET
                    agent_id = excluded.agent_id,
                    record_json = excluded.record_json`,
        );
    };
    const readActiveWait = async (
        ctx: Context,
        agentId: string,
    ): Promise<SchedulingWaitingRecord | undefined> => {
        const rows = await agentDatabaseRows<WaitRow>(
            dbFor(ctx),
            sql`SELECT record_json
            FROM happy_scheduling_waits
            WHERE agent_id = ${agentId} AND json_extract(record_json, '$.status') = 'waiting'
            ORDER BY json_extract(record_json, '$.dueAt'),
                json_extract(record_json, '$.startedAt'), id
            LIMIT 1`,
        );
        if (rows[0] === undefined) return undefined;
        const wait = parse(rows[0].record_json, "active wait");
        if (!Value.Check(schedulingWaitingRecordSchema, wait)) {
            throw new Error("Scheduling database returned an invalid active wait.");
        }
        return wait as SchedulingWaitingRecord;
    };
    const listWaitingAgents = async (ctx: Context): Promise<string[]> => {
        const rows = await agentDatabaseRows<{ agent_id: string }>(
            dbFor(ctx),
            sql`SELECT DISTINCT agent_id
            FROM happy_scheduling_waits
            WHERE json_extract(record_json, '$.status') = 'waiting'
            ORDER BY agent_id`,
        );
        return rows.map(({ agent_id }) => agent_id);
    };
    const readTimer = async (ctx: Context, id: string): Promise<SchedulingTimer | undefined> => {
        const rows = await agentDatabaseRows<TimerRow>(
            dbFor(ctx),
            sql`SELECT timer_json FROM happy_scheduling_timers WHERE id = ${id} LIMIT 1`,
        );
        return rows[0] === undefined ? undefined : timerOf(rows[0]);
    };
    const writeTimer = async (ctx: Context, timer: SchedulingTimer): Promise<void> => {
        await agentDatabaseRun(
            dbFor(ctx),
            sql`INSERT INTO happy_scheduling_timers (id, agent_id, due_at, status, timer_json)
                VALUES (
                    ${timer.id}, ${timer.agentId}, ${timer.dueAt}, ${timer.status},
                    ${JSON.stringify(timer)}
                )
                ON CONFLICT(id) DO UPDATE SET
                    agent_id = excluded.agent_id,
                    due_at = excluded.due_at,
                    status = excluded.status,
                    timer_json = excluded.timer_json`,
        );
    };
    const listAgentTimers = async (ctx: Context, agentId: string): Promise<SchedulingTimer[]> => {
        const rows = await agentDatabaseRows<TimerRow>(
            dbFor(ctx),
            sql`SELECT timer_json FROM happy_scheduling_timers
                WHERE agent_id = ${agentId} AND status = 'pending'
                ORDER BY due_at, id
                LIMIT ${MAX_SCHEDULING_TIMERS_PER_AGENT + 1}`,
        );
        return rows.map(timerOf);
    };
    const listPendingTimers = async (
        ctx: Context,
        query: SchedulingPendingQuery,
    ): Promise<SchedulingTimer[]> => {
        if (!Value.Check(schedulingPendingQuerySchema, query)) {
            throw new Error("Scheduling pending query is invalid.");
        }
        const after =
            query.after === undefined
                ? sql``
                : sql` AND (due_at > ${query.after.dueAt}
                    OR (due_at = ${query.after.dueAt} AND id > ${query.after.id}))`;
        const rows = await agentDatabaseRows<TimerRow>(
            dbFor(ctx),
            sql`SELECT timer_json FROM happy_scheduling_timers
                WHERE status = 'pending'${after}
                ORDER BY due_at, id
                LIMIT ${query.limit}`,
        );
        return rows.map(timerOf);
    };
    const deleteSettledTimers = async (
        ctx: Context,
        agentId: string,
        dueBefore: number,
    ): Promise<void> => {
        await agentDatabaseRun(
            dbFor(ctx),
            sql`DELETE FROM happy_scheduling_timers
                WHERE agent_id = ${agentId} AND status != 'pending' AND due_at < ${dueBefore}`,
        );
    };
    const deleteAgentTimers = async (ctx: Context, agentId: string): Promise<void> => {
        await agentDatabaseRun(
            dbFor(ctx),
            sql`DELETE FROM happy_scheduling_timers WHERE agent_id = ${agentId}`,
        );
    };
    return {
        readWait,
        writeWait,
        readActiveWait,
        listWaitingAgents,
        readTimer,
        writeTimer,
        listAgentTimers,
        listPendingTimers,
        deleteSettledTimers,
        deleteAgentTimers,
    };
}

interface WaitRow {
    readonly record_json: string;
}

interface TimerRow {
    readonly timer_json: string;
}

function timerOf(row: TimerRow): SchedulingTimer {
    const timer = parse(row.timer_json, "timer");
    if (!Value.Check(schedulingTimerSchema, timer)) {
        throw new Error("Scheduling database returned an invalid timer.");
    }
    return timer as SchedulingTimer;
}

function parse(value: unknown, label: string): unknown {
    if (typeof value !== "string") throw new Error(`Scheduling ${label} is not JSON text.`);
    try {
        return JSON.parse(value) as unknown;
    } catch {
        throw new Error(`Scheduling ${label} contains invalid JSON.`);
    }
}
