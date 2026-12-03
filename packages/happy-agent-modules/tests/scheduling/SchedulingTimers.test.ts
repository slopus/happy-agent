import { DatabaseSync } from "node:sqlite";

import type { AgentModuleSystemScope } from "@slopus/happy-agent-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SchedulingEvent } from "../../sources/scheduling/SchedulingEvent.js";
import { MAX_SCHEDULING_RECOVERY_BATCH } from "../../sources/scheduling/SchedulingStore.js";
import { countdownText } from "../../sources/scheduling/schedulingTime.js";
import type { UserEnvironmentModule } from "../../sources/userEnvironment/index.js";
import {
    advance,
    armedAlarms,
    schedulingHarness,
    settle,
    START_TIME,
    useSchedulingClock,
} from "./support/schedulingHarness.js";

const agentId = "agenta";
const other = "agentb";
const MINUTE = 60_000;

describe("Timers", () => {
    beforeEach(() => {
        useSchedulingClock();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("steers a notice into its own agent when it fires, and is done", async () => {
        const harness = await schedulingHarness("timer-fires");
        try {
            const timer = await harness.module.setTimer(harness.database.context, agentId, {
                id: "timerone",
                in: { minutes: 5 },
            });
            expect(timer).toMatchObject({
                status: "pending",
                repeats: false,
                dueAt: START_TIME + 5 * MINUTE,
            });
            expect(await harness.module.timerView(harness.database.context, timer)).toEqual({
                timerId: "timerone",
                nextAt: "Thursday 1970-01-01 00:05 (UTC)",
                nextIn: "5m",
            });
            expect(harness.agents.steered).toEqual([]);

            await advance(5 * MINUTE);

            expect(harness.agents.steered).toEqual([
                {
                    agentId,
                    role: "system",
                    text: "⏰ Timer timerone fired at Thursday 1970-01-01 00:05 (UTC)",
                    id: expect.stringMatching(/^[a-z][a-z0-9]{1,31}$/),
                    metadata: { scheduling: { timerId: "timerone" } },
                },
            ]);
            expect(
                await harness.module.getTimer(harness.database.context, agentId, "timerone"),
            ).toMatchObject({ status: "fired", lastFiredAt: START_TIME + 5 * MINUTE });
            expect(armedAlarms()).toBe(0);
        } finally {
            harness.close();
        }
    });

    it("writes its times in the person's time zone when the user environment knows it", async () => {
        const userEnvironment = {
            timeForAgent: async (_ctx: unknown, id: string, at: number) =>
                `${id} at ${String(at)} (UTC-8)`,
        } as unknown as UserEnvironmentModule;
        const harness = await schedulingHarness("timer-zone", { userEnvironment });
        try {
            const timer = await harness.module.setTimer(harness.database.context, agentId, {
                id: "timerzone",
                in: "1h 30m",
            });
            expect(await harness.module.timerView(harness.database.context, timer)).toEqual({
                timerId: "timerzone",
                nextAt: `agenta at ${String(START_TIME + 90 * MINUTE)} (UTC-8)`,
                nextIn: "1h 30m",
            });
            await advance(90 * MINUTE);
            expect(harness.agents.steered[0]?.text).toBe(
                `⏰ Timer timerzone fired at agenta at ${String(START_TIME + 90 * MINUTE)} (UTC-8)`,
            );
        } finally {
            harness.close();
        }
    });

    it("fires a repeating timer every period until it is cancelled", async () => {
        const harness = await schedulingHarness("timer-repeats");
        try {
            await harness.module.setTimer(harness.database.context, agentId, {
                id: "timerloop",
                in: { minutes: 10 },
                repeats: true,
            });
            await advance(30 * MINUTE);
            expect(harness.agents.steered).toHaveLength(3);
            expect(
                await harness.module.getTimer(harness.database.context, agentId, "timerloop"),
            ).toMatchObject({
                status: "pending",
                dueAt: START_TIME + 40 * MINUTE,
                lastFiredAt: START_TIME + 30 * MINUTE,
            });

            await expect(
                harness.module.cancelTimer(harness.database.context, agentId, {
                    timerId: "timerloop",
                }),
            ).resolves.toEqual({ timerId: "timerloop", status: "cancelled", cancelled: true });
            await advance(30 * MINUTE);
            expect(harness.agents.steered).toHaveLength(3);
            expect(armedAlarms()).toBe(0);
        } finally {
            harness.close();
        }
    });

    it("fires once after downtime, then counts its period from that firing", async () => {
        const first = await schedulingHarness("timer-downtime");
        try {
            await first.module.setTimer(first.database.context, agentId, {
                id: "timerdown",
                in: { minutes: 1 },
                repeats: true,
            });
            first.module.stop();
            // The daemon is down through ten periods.
            await advance(10 * MINUTE);
            expect(first.agents.steered).toEqual([]);

            const second = await schedulingHarness("timer-downtime", {
                agents: first.agents,
                database: first.database,
            });
            await settle();
            expect(second.agents.steered).toHaveLength(1);
            expect(
                await second.module.getTimer(second.database.context, agentId, "timerdown"),
            ).toMatchObject({ dueAt: START_TIME + 11 * MINUTE, status: "pending" });
            second.module.stop();
        } finally {
            first.close();
        }
    });

    it("fires again, rather than going quiet, when it comes due while it is still firing", async () => {
        const harness = await schedulingHarness("timer-due-while-firing");
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, {
                id: "timerjump",
                in: { minutes: 1 },
                repeats: true,
            });
            // The clock jumps 61 seconds while the first firing is still committing, so its next
            // alarm is already due when that firing arms it.
            harness.agents.beforeNextSteer(() => {
                vi.setSystemTime(Date.now() + 61_000);
            });
            await advance(MINUTE);

            expect(harness.agents.steered).toHaveLength(2);
            const timer = await harness.module.getTimer(ctx, agentId, "timerjump");
            expect(timer).toMatchObject({ status: "pending", lastFiredAt: Date.now() });
            expect(timer?.dueAt).toBe(Date.now() + MINUTE);
            expect(armedAlarms()).toBe(1);

            await advance(MINUTE);
            expect(harness.agents.steered).toHaveLength(3);
        } finally {
            harness.close();
        }
    });

    it("fires a timer that came due during downtime only once the agent collection is open", async () => {
        const first = await schedulingHarness("timer-after-start");
        try {
            await first.module.setTimer(first.database.context, agentId, {
                id: "timeropen",
                in: { minutes: 1 },
            });
            first.module.stop();
            await advance(10 * MINUTE);

            const second = await schedulingHarness("timer-after-start", {
                agents: first.agents,
                database: first.database,
                beforeStartOnly: true,
            });
            await settle();
            expect(second.agents.steered).toEqual([]);
            expect(armedAlarms()).toBe(0);

            await second.hooks.afterStart?.(second.database.context, second.agents.ref);
            await settle();
            expect(second.agents.steered).toHaveLength(1);
            second.module.stop();
        } finally {
            first.close();
        }
    });

    it("arms every pending timer at start, however many share one due time", async () => {
        const first = await schedulingHarness("timer-recovery-pages");
        try {
            const ctx = first.database.context;
            const agents = Math.ceil((MAX_SCHEDULING_RECOVERY_BATCH + 1) / 48);
            for (let agent = 0; agent < agents; agent += 1) {
                for (let timer = 0; timer < 48; timer += 1) {
                    await first.module.setTimer(ctx, `agent${String(agent)}`, {
                        id: `timer${String(agent)}x${String(timer)}`,
                        in: { minutes: 10 },
                    });
                }
            }
            first.module.stop();
            expect(armedAlarms()).toBe(0);

            const second = await schedulingHarness("timer-recovery-pages", {
                agents: first.agents,
                database: first.database,
            });
            expect(armedAlarms()).toBe(agents * 48);
            second.module.stop();
        } finally {
            first.close();
        }
    });

    it("refuses a repeating timer under a minute and any timer past a day", async () => {
        const harness = await schedulingHarness("timer-bounds");
        try {
            await expect(
                harness.module.setTimer(harness.database.context, agentId, {
                    in: { seconds: 30 },
                    repeats: true,
                }),
            ).rejects.toThrow("A repeating timer needs at least 1 minute.");
            await expect(
                harness.module.setTimer(harness.database.context, agentId, { in: "25h" }),
            ).rejects.toThrow("longer than the 1 day limit");
            await expect(
                harness.module.setTimer(harness.database.context, agentId, { in: "30s" }),
            ).resolves.toMatchObject({ repeats: false, dueAt: START_TIME + 30_000 });
        } finally {
            harness.close();
        }
    });

    it("lists only the agent's own pending timers, soonest first", async () => {
        const harness = await schedulingHarness("timer-list");
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timerlate", in: "2h" });
            await harness.module.setTimer(ctx, agentId, {
                id: "timersoon",
                in: "5m",
                repeats: true,
            });
            await harness.module.setTimer(ctx, agentId, { id: "timergone", in: "1m" });
            await harness.module.setTimer(ctx, other, { id: "timerother", in: "1m" });
            await advance(MINUTE);

            expect(await harness.module.listTimerViews(ctx, agentId)).toEqual([
                {
                    timerId: "timersoon",
                    nextAt: "Thursday 1970-01-01 00:05 (UTC)",
                    nextIn: "4m",
                    repeats: true,
                },
                {
                    timerId: "timerlate",
                    nextAt: "Thursday 1970-01-01 02:00 (UTC)",
                    nextIn: "1h 59m",
                    repeats: false,
                },
            ]);
        } finally {
            harness.close();
        }
    });

    it("cancels only the agent's own timers, and leaves a fired one fired", async () => {
        const harness = await schedulingHarness("timer-cancel");
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timerfired", in: "1m" });
            await harness.module.setTimer(ctx, other, { id: "timertheirs", in: "5m" });
            await advance(MINUTE);

            const late = await harness.module.cancelTimer(ctx, agentId, { timerId: "timerfired" });
            expect(late).toEqual({ timerId: "timerfired", status: "fired", cancelled: false });
            expect(harness.module.formatCancellationForModel(late)).toBe(
                "Timer timerfired already fired; there was nothing to cancel.",
            );
            await expect(
                harness.module.cancelTimer(ctx, agentId, { timerId: "timertheirs" }),
            ).rejects.toThrow('Timer "timertheirs" does not exist.');

            const cancelled = await harness.module.cancelTimer(ctx, other, {
                timerId: "timertheirs",
            });
            expect(harness.module.formatCancellationForModel(cancelled)).toBe(
                "Timer timertheirs is cancelled.",
            );
            // A replayed cancellation finds the timer already cancelled.
            expect(
                harness.module.formatCancellationForModel(
                    await harness.module.cancelTimer(ctx, other, { timerId: "timertheirs" }),
                ),
            ).toBe("Timer timertheirs was already cancelled.");
        } finally {
            harness.close();
        }
    });

    it("ends a wait its agent is holding when it fires", async () => {
        const harness = await schedulingHarness("timer-ends-wait");
        try {
            await harness.module.setTimer(harness.database.context, agentId, {
                id: "timerwake",
                in: { seconds: 30 },
            });
            const waiting = harness.module.wait(harness.database.context, agentId, {
                id: "waitforit",
                duration: { hours: 2 },
            });
            await settle();

            await advance(30_000);

            expect(await waiting).toMatchObject({ outcome: "interrupted", elapsedMs: 30_000 });
        } finally {
            harness.close();
        }
    });

    it("cancels every timer of an agent when it is archived", async () => {
        const harness = await schedulingHarness("timer-archived");
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timerarchone", in: "5m" });
            await harness.module.setTimer(ctx, agentId, {
                id: "timerarchtwo",
                in: "5m",
                repeats: true,
            });
            await harness.module.setTimer(ctx, other, { id: "timerkept", in: "5m" });

            await harness.hooks.agentArchivedTransact?.(ctx, {} as AgentModuleSystemScope, {
                id: agentId,
                metadata: undefined,
            });
            await advance(5 * MINUTE);

            expect(harness.agents.steered.map((message) => message.agentId)).toEqual([other]);
            expect(await harness.module.listTimers(ctx, agentId)).toEqual([]);
            expect(await harness.module.getTimer(ctx, agentId, "timerarchtwo")).toMatchObject({
                status: "cancelled",
            });
        } finally {
            harness.close();
        }
    });

    it("cancels instead of firing when its agent is archived or gone by then", async () => {
        const harness = await schedulingHarness("timer-agent-gone");
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timerlost", in: "1m" });
            await harness.module.setTimer(ctx, other, { id: "timerorphan", in: "1m" });
            harness.agents.archive(agentId);
            harness.agents.remove(other);

            await advance(MINUTE);

            expect(harness.agents.steered).toEqual([]);
            expect(await harness.module.getTimer(ctx, agentId, "timerlost")).toMatchObject({
                status: "cancelled",
            });
            expect(await harness.module.getTimer(ctx, other, "timerorphan")).toMatchObject({
                status: "cancelled",
            });
        } finally {
            harness.close();
        }
    });

    it("forgets every timer of an erased agent", async () => {
        const harness = await schedulingHarness("timer-erased");
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timererased", in: "5m" });
            await harness.hooks.agentArchivedTransact?.(ctx, {} as AgentModuleSystemScope, {
                id: agentId,
                metadata: undefined,
            });
            await harness.hooks.agentErasedTransact?.(ctx, {} as AgentModuleSystemScope, {
                id: agentId,
                metadata: undefined,
            });

            expect(await harness.module.getTimer(ctx, agentId, "timererased")).toBeUndefined();
        } finally {
            harness.close();
        }
    });

    it("tries again a minute later when its notice cannot be steered", async () => {
        const harness = await schedulingHarness("timer-retry");
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timerretry", in: "1m" });
            harness.agents.failNextSteers("The agent could not be reached.");
            await advance(MINUTE);
            expect(harness.agents.steered).toEqual([]);
            expect(await harness.module.getTimer(ctx, agentId, "timerretry")).toMatchObject({
                status: "pending",
            });

            harness.agents.failNextSteers(undefined);
            await advance(MINUTE);
            expect(harness.agents.steered).toHaveLength(1);
            expect(await harness.module.getTimer(ctx, agentId, "timerretry")).toMatchObject({
                status: "fired",
                lastFiredAt: START_TIME + 2 * MINUTE,
            });
        } finally {
            harness.close();
        }
    });

    it("tries again a minute later even when the database fails as the firing fails", async () => {
        const harness = await schedulingHarness("timer-retry-database");
        const prepare = DatabaseSync.prototype.prepare;
        let broken = false;
        const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
            this: DatabaseSync,
            query: string,
        ) {
            if (broken && query.includes("FROM happy_scheduling_timers")) {
                throw new Error("The database is unavailable.");
            }
            return prepare.call(this, query);
        });
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timerdbretry", in: "1m" });
            harness.agents.failNextSteers("The agent could not be reached.");
            harness.agents.beforeNextSteer(() => {
                broken = true;
            });
            await advance(MINUTE);
            broken = false;
            harness.agents.failNextSteers(undefined);
            expect(harness.agents.steered).toEqual([]);
            expect(armedAlarms()).toBe(1);

            await advance(MINUTE);
            expect(harness.agents.steered).toHaveLength(1);
            expect(await harness.module.getTimer(ctx, agentId, "timerdbretry")).toMatchObject({
                status: "fired",
                lastFiredAt: START_TIME + 2 * MINUTE,
            });
        } finally {
            spy.mockRestore();
            harness.close();
        }
    });

    it("arms every pending timer when the process starts again", async () => {
        const first = await schedulingHarness("timer-recovered");
        try {
            await first.module.setTimer(first.database.context, agentId, {
                id: "timerlives",
                in: { minutes: 10 },
            });
            first.module.stop();
            expect(armedAlarms()).toBe(0);

            const second = await schedulingHarness("timer-recovered", {
                agents: first.agents,
                database: first.database,
            });
            expect(armedAlarms()).toBe(1);

            await advance(10 * MINUTE);
            expect(second.agents.steered).toHaveLength(1);
            second.module.stop();
        } finally {
            first.close();
        }
    });

    it("treats the same durable call as one timer, not two", async () => {
        const harness = await schedulingHarness("timer-replay");
        try {
            const ctx = harness.database.context;
            const first = await harness.module.setTimer(ctx, agentId, {
                id: "timeronce",
                in: "20s",
            });
            const replayed = await harness.module.setTimer(ctx, agentId, {
                id: "timeronce",
                in: "20s",
            });
            expect(replayed).toEqual(first);
            await expect(
                harness.module.setTimer(ctx, agentId, { id: "timeronce", in: "40s" }),
            ).rejects.toThrow('Timer "timeronce" already exists.');

            await advance(20_000);
            expect(harness.agents.steered).toHaveLength(1);
        } finally {
            harness.close();
        }
    });

    it("gives every subscriber the same frozen event, before and after the commit", async () => {
        const transactional: SchedulingEvent[] = [];
        const postCommit: SchedulingEvent[] = [];
        const harness = await schedulingHarness("timer-events");
        harness.module.onEventTransactional((_ctx, event) => {
            transactional.push(event);
        });
        harness.module.onEvent((_ctx, event) => {
            postCommit.push(event);
        });
        try {
            const ctx = harness.database.context;
            await harness.module.setTimer(ctx, agentId, { id: "timerseen", in: "5s" });
            await advance(5_000);
            await harness.module.setTimer(ctx, agentId, { id: "timerdropped", in: "5s" });
            await harness.module.cancelTimer(ctx, agentId, { timerId: "timerdropped" });
            await settle();

            expect(transactional.map((event) => event.type)).toEqual([
                "timer_set",
                "timer_fired",
                "timer_set",
                "timer_cancelled",
            ]);
            expect(postCommit).toEqual(transactional);
            expect(Object.isFrozen(transactional[0])).toBe(true);
        } finally {
            harness.close();
        }
    });

    it("rejects a timer when a transactional subscriber throws", async () => {
        const harness = await schedulingHarness("timer-transactional-failure");
        harness.module.onEventTransactional(() => {
            throw new Error("reject this timer");
        });
        try {
            await expect(
                harness.module.setTimer(harness.database.context, agentId, {
                    id: "timerrejected",
                    in: "5s",
                }),
            ).rejects.toThrow("reject this timer");
            expect(
                await harness.module.getTimer(harness.database.context, agentId, "timerrejected"),
            ).toBeUndefined();
            expect(armedAlarms()).toBe(0);
        } finally {
            harness.close();
        }
    });

    it("writes how long until a timer fires the way a countdown does", () => {
        expect(countdownText(0)).toBe("0s");
        expect(countdownText(45_000)).toBe("45s");
        expect(countdownText(90_000)).toBe("1m 30s");
        expect(countdownText(5 * MINUTE)).toBe("5m");
        expect(countdownText(5 * 60 * MINUTE + 59 * MINUTE + 10_000)).toBe("5h 59m");
        expect(countdownText(24 * 60 * MINUTE)).toBe("24h");
    });

    it("takes only the user environment module as an argument", async () => {
        const exports = await import("../../sources/scheduling/index.js");
        expect("scheduleMessageTool" in exports).toBe(false);
        expect(exports.SchedulingModule.length).toBe(1);
    });
});
