import {
    agentDatabase,
    withAgentDatabase,
    type AgentModule,
    type AgentModuleAgentLifecycle,
    type AgentModuleHooks,
    type AgentModuleScope,
    type AgentModuleSystemScope,
    type AgentSystemRef,
    type AnyAgentTool,
} from "@slopus/happy-agent-base";
import type { SessionToolResultMessage } from "@slopus/happy-providers";
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { afterCommit, detach, shutdown, type Context } from "@steve.kite/stdlib";

import type { UserEnvironmentModule } from "../userEnvironment/index.js";
import {
    MAX_SCHEDULING_TIMERS_PER_AGENT,
    schedulingAgentIdSchema,
    schedulingCancelTimerInputSchema,
    schedulingTimerIdSchema,
    schedulingTimerInputSchema,
    schedulingTimestampSchema,
    schedulingWaitIdSchema,
    schedulingWaitInputSchema,
    schedulingWaitUntilInputSchema,
    type SchedulingCancelTimerInput,
    type SchedulingSuspendedRecord,
    type SchedulingTimer,
    type SchedulingTimerCancellation,
    type SchedulingTimerInput,
    type SchedulingTimerListEntry,
    type SchedulingTimerView,
    type SchedulingWaitInput,
    type SchedulingWaitRecord,
    type SchedulingWaitResult,
    type SchedulingWaitUntilInput,
    type SchedulingWaitingRecord,
    type SchedulingWaitInterval,
} from "./Scheduling.js";
import {
    schedulingEventListenerSchema,
    schedulingEventSchema,
    type SchedulingEvent,
    type SchedulingEventListener,
    type SchedulingUnsubscribe,
} from "./SchedulingEvent.js";
import {
    assertSchedulingPendingTimers,
    assertSchedulingTimer,
    assertSchedulingWaitRecord,
    assertSchedulingWaitResult,
    MAX_SCHEDULING_RECOVERY_BATCH,
    type SchedulingStore,
} from "./SchedulingStore.js";
import {
    SchedulingSuspensions,
    type SchedulingSuspensionOutcome,
} from "./SchedulingSuspensions.js";
import { SchedulingAlarm } from "./SchedulingAlarm.js";
import {
    timerCancellationText,
    timerFiredText,
    utcTimeText,
    waitText,
} from "./schedulingFormat.js";
import {
    countdownText,
    durationMilliseconds,
    humanDuration,
    instantMilliseconds,
} from "./schedulingTime.js";
import { createSqliteSchedulingStorage, schedulingMigrations } from "./SqliteSchedulingStorage.js";
import { cancelTimerTool } from "./tools/cancel_timer.js";
import { listTimersTool } from "./tools/list_timers.js";
import { setTimerTool } from "./tools/set_timer.js";
import { waitTool } from "./tools/wait.js";
import { waitUntilTool } from "./tools/wait_until.js";

const DAY = 24 * 60 * 60 * 1_000;

/** An agent's metadata once it has been archived. */
const archivedAgentMetadataSchema = Type.Object({ archivedAt: Type.Number() });

/** The longest a single `wait` or `wait_until` may hold an agent. */
export const MAX_SCHEDULING_WAIT_DURATION = DAY;
/** The longest a timer may run before it fires, and the longest a repeating timer's period. */
export const MAX_SCHEDULING_HORIZON = DAY;
/** The shortest period a repeating timer may have. */
export const MIN_SCHEDULING_REPEAT = 60_000;
/** How long a fired or cancelled timer is kept before the agent's next timer forgets it. */
const SETTLED_TIMER_RETENTION = DAY;
/** How long a timer whose firing failed waits before it tries again. */
const FIRE_RETRY_DELAY = 60_000;

/**
 * Waiting, and timers an agent sets for itself.
 *
 * Scheduling keeps its own time. Nothing outside it holds the alarms, decides when a timer is
 * due, or wakes the agent: the module writes a durable row, arms its own alarm, and when that
 * alarm goes off it steers a notice into the agent itself through the agent collection. A restart
 * re-arms every pending row from the table, which is the only place the work is really recorded —
 * the alarms are just this process's memory of it.
 *
 * A wait is the same idea seen from the other side. The row says what is being waited for and
 * until when; the suspension holding the tool call is ephemeral. Any message into the agent's
 * chat ends the wait early, and the model is told how much time really passed rather than how
 * much it asked for.
 */
export class SchedulingModule implements AgentModule {
    readonly name = "scheduling";
    readonly migrations = schedulingMigrations;

    readonly #store: SchedulingStore = createSqliteSchedulingStorage();
    readonly #suspensions = new SchedulingSuspensions();

    /** Subscribers taken after construction, inside and after the committing transaction. */
    readonly #transactionalListeners = new Set<SchedulingEventListener>();
    readonly #postCommitListeners = new Set<SchedulingEventListener>();

    /**
     * Live alarms for pending timers, the timers currently firing, and those whose alarm went off
     * again while they were, which fire once the current firing is over.
     */
    readonly #alarms = new Map<string, SchedulingAlarm>();
    readonly #firing = new Set<string>();
    readonly #refiring = new Set<string>();

    readonly #userEnvironment: UserEnvironmentModule | undefined;
    #agents: AgentSystemRef | undefined;
    #ownCtx: Context | undefined;

    /**
     * @param userEnvironment The person's time zone, in which a timer's times are written.
     * Without it, they are written in UTC.
     */
    constructor(userEnvironment?: UserEnvironmentModule) {
        this.#userEnvironment = userEnvironment;
    }

    /**
     * Take the agent collection.
     *
     * A timer fires long after the call that set it, and settling a wait outlives the call that
     * ended it, so both run on a context of the module's own derived here rather than on a tool
     * call's, which may be gone by then.
     */
    readonly beforeStart = async (
        ctx: Context,
        agents: AgentSystemRef,
    ): Promise<AgentModuleHooks> => {
        this.#agents = agents;
        // Detaching drops the database along with the caller's lifetime, and firing and wait
        // settlement need it for the rest of the process's life, so it is carried onto the
        // module's own context.
        const database = agentDatabase(ctx);
        if (database === undefined) {
            throw new Error("Scheduling was started without an agent database.");
        }
        this.#ownCtx = withAgentDatabase(detach(ctx).named("scheduling"), database);
        return this.#hooks;
    };

    readonly #hooks: AgentModuleHooks = {
        // Re-arm everything the last process left pending. A timer that came due while the daemon
        // was down fires as soon as it is armed, and firing asks the agent collection about its
        // agent, which admits nothing until every module's beforeStart has finished.
        afterStart: async (ctx: Context): Promise<void> => {
            await this.#recoverPending(ctx);
        },
        // A timer only ever wakes the agent that set it, so every agent, subtask or not, has them.
        tools: (_ctx: Context, scope: AgentModuleScope): readonly AnyAgentTool[] => {
            this.#assertAgentId(scope.agent.id, "tool agent");
            return [
                waitTool(this, scope.agent.id),
                waitUntilTool(this, scope.agent.id),
                setTimerTool(this, scope.agent.id),
                listTimersTool(this, scope.agent.id),
                cancelTimerTool(this, scope.agent.id),
            ];
        },
        // An archived agent is done working, so nothing it set may wake it again.
        agentArchivedTransact: async (
            ctx: Context,
            _scope: AgentModuleSystemScope,
            agent: AgentModuleAgentLifecycle,
        ): Promise<void> => {
            if (!Value.Check(schedulingAgentIdSchema, agent.id)) return;
            await ctx.inTx(async (txCtx) => {
                await this.#cancelAgentTimers(txCtx, agent.id);
            });
        },
        // An erased agent leaves nothing behind, including the timers it set.
        agentErasedTransact: async (
            ctx: Context,
            _scope: AgentModuleSystemScope,
            agent: AgentModuleAgentLifecycle,
        ): Promise<void> => {
            if (!Value.Check(schedulingAgentIdSchema, agent.id)) return;
            await ctx.inTx(async (txCtx) => {
                await this.#store.deleteAgentTimers(txCtx, agent.id);
            });
        },
        // An agent left holding a waiting row is restored as the collection starts, even when it
        // owes no work: an orphaned row must stop reporting its interval then, not whenever
        // something next uses the agent.
        agentsToRestoreTransact: async (ctx: Context): Promise<readonly string[]> =>
            await this.#store.listWaitingAgents(ctx),
        // A message this agent has taken into its conversation is the plainest possible proof that
        // it is no longer idle, so any wait it is still holding ends here.
        // Restoration runs before any restored agent's loop starts, so no call in this process
        // holds a wait yet. Each one the last process left waiting is suspended until its own
        // tool call replays and resumes it; one whose call was already answered never comes back
        // and must not go on reporting an interval nobody is waiting through.
        agentRestoredTransact: async (
            ctx: Context,
            _scope: AgentModuleSystemScope,
            agent: AgentModuleAgentLifecycle,
        ): Promise<void> => {
            if (!Value.Check(schedulingAgentIdSchema, agent.id)) return;
            await ctx.inTx(async (txCtx) => {
                await this.#suspendLeftoverWaits(txCtx, agent.id);
            });
        },
        messageAccepted: (_ctx: Context, scope: AgentModuleScope): void => {
            this.#suspensions.interrupt(scope.agent.id);
        },
        // A wait is live only while its tool call is. Agent Base can answer the call without the
        // wait settling first: an abort or close commits its answer before the wait wakes, and a
        // shutdown can commit the error a wait threw while leaving its row for replay. Whatever
        // the answer, the wait it belonged to ends in the transaction that records it.
        afterToolCallTransact: async (
            ctx: Context,
            scope: AgentModuleScope,
            result: SessionToolResultMessage,
        ): Promise<void> => {
            const agentId = scope.agent.id;
            if (
                !Value.Check(schedulingAgentIdSchema, agentId) ||
                !Value.Check(schedulingWaitIdSchema, result.callId)
            ) {
                return;
            }
            await ctx.inTx(async (txCtx) => {
                const wait = await this.#readWait(txCtx, agentId, result.callId);
                if (wait === undefined || !isUnsettled(wait)) return;
                await this.#settleWait(txCtx, wait, "interrupted");
            });
        },
    };

    /**
     * Watch scheduling inside the transaction that commits the change.
     *
     * A transactional subscriber runs before the commit, so throwing from one rejects the mutation
     * that produced the event. Returns the function that ends the subscription.
     */
    onEventTransactional(listener: SchedulingEventListener): SchedulingUnsubscribe {
        return this.#subscribe(this.#transactionalListeners, listener);
    }

    /**
     * Watch scheduling after the outermost transaction has committed.
     *
     * A post-commit subscriber cannot undo anything, so a failure in one is logged and the
     * remaining subscribers still see the event. Returns the function that ends the subscription.
     */
    onEvent(listener: SchedulingEventListener): SchedulingUnsubscribe {
        return this.#subscribe(this.#postCommitListeners, listener);
    }

    /** Pause an agent for a bounded duration. */
    async wait(
        ctx: Context,
        agentId: string,
        input: SchedulingWaitInput,
    ): Promise<SchedulingWaitResult> {
        this.#assertInput(schedulingWaitInputSchema, input, "wait input");
        return await this.#wait(ctx, agentId, input.id, "wait", (startedAt) =>
            this.#dueFromDuration(startedAt, durationMilliseconds(input.duration)),
        );
    }

    /** Pause an agent until a bounded date, resolving immediately for a date already past. */
    async waitUntil(
        ctx: Context,
        agentId: string,
        input: SchedulingWaitUntilInput,
    ): Promise<SchedulingWaitResult> {
        this.#assertInput(schedulingWaitUntilInputSchema, input, "wait until input");
        return await this.#wait(ctx, agentId, input.id, "wait_until", (startedAt) =>
            this.#dueFromInstant(startedAt, instantMilliseconds(input.at)),
        );
    }

    /** The earliest active interval, read from the caller's transaction snapshot. */
    async readActiveWait(ctx: Context, agentId: string): Promise<SchedulingWaitInterval | null> {
        this.#assertAgentId(agentId, "acting agent");
        return await ctx.inTx(async (txCtx) => {
            const wait = await this.#store.readActiveWait(txCtx, agentId);
            return wait === undefined ? null : { startedAt: wait.startedAt, dueAt: wait.dueAt };
        });
    }

    /**
     * End every wait this agent is holding, because something has arrived for it.
     *
     * Happy Agent calls this when a person submits or steers a message into a session: a queued message
     * does not reach the agent's conversation until its current turn ends, and its current turn is
     * exactly what the wait is holding open.
     */
    interruptWaits(_ctx: Context, agentId: string): void {
        this.#assertAgentId(agentId, "acting agent");
        this.#suspensions.interrupt(agentId);
    }

    /**
     * Set a timer for an agent itself: it fires `in` from now, and a repeating one fires again
     * every `in` after that until it is cancelled.
     */
    async setTimer(
        ctx: Context,
        agentId: string,
        input: SchedulingTimerInput,
    ): Promise<SchedulingTimer> {
        this.#assertAgentId(agentId, "acting agent");
        this.#assertInput(schedulingTimerInputSchema, input, "timer");
        const intervalMs = durationMilliseconds(input.in);
        const repeats = input.repeats ?? false;
        if (intervalMs > MAX_SCHEDULING_HORIZON) {
            throw new Error(
                `That is longer than the ${humanDuration(MAX_SCHEDULING_HORIZON)} limit.`,
            );
        }
        if (repeats && intervalMs < MIN_SCHEDULING_REPEAT) {
            throw new Error(
                `A repeating timer needs at least ${humanDuration(MIN_SCHEDULING_REPEAT)}.`,
            );
        }
        const timer = await ctx.inTx(async (txCtx) => {
            const id = input.id ?? this.#newId();
            const existing = await this.#readTimer(txCtx, id);
            if (existing !== undefined) {
                // The same durable tool call, running a second time after a restart.
                if (
                    existing.agentId !== agentId ||
                    existing.intervalMs !== intervalMs ||
                    existing.repeats !== repeats
                ) {
                    throw new Error(`Timer "${id}" already exists.`);
                }
                return existing;
            }
            const now = this.#now();
            await this.#store.deleteSettledTimers(txCtx, agentId, now - SETTLED_TIMER_RETENTION);
            const pending = await this.#readPendingTimers(txCtx, agentId);
            if (pending.length >= MAX_SCHEDULING_TIMERS_PER_AGENT) {
                throw new Error(
                    `You already have ${MAX_SCHEDULING_TIMERS_PER_AGENT} timers. Cancel one first.`,
                );
            }
            const created: SchedulingTimer = {
                id,
                agentId,
                intervalMs,
                repeats,
                dueAt: this.#dueAt(now + intervalMs),
                status: "pending",
                createdAt: now,
                updatedAt: now,
            };
            await this.#writeTimer(txCtx, created);
            await this.#announce(
                txCtx,
                this.#event({ type: "timer_set", agentId, timer: created }),
            );
            afterCommit(txCtx, () => {
                this.#arm(created);
            });
            return created;
        });
        return structuredClone(timer);
    }

    /** Cancel one of an agent's own timers. One that already fired or was cancelled stays so. */
    async cancelTimer(
        ctx: Context,
        agentId: string,
        input: SchedulingCancelTimerInput,
    ): Promise<SchedulingTimerCancellation> {
        this.#assertAgentId(agentId, "acting agent");
        this.#assertInput(schedulingCancelTimerInputSchema, input, "timer cancellation");
        return await ctx.inTx(async (txCtx) => {
            const before = await this.#readTimer(txCtx, input.timerId);
            if (before === undefined || before.agentId !== agentId) {
                throw new Error(`Timer "${input.timerId}" does not exist.`);
            }
            if (before.status !== "pending") {
                return { timerId: before.id, status: before.status, cancelled: false };
            }
            await this.#cancel(txCtx, before);
            return { timerId: before.id, status: "cancelled", cancelled: true };
        });
    }

    /** An agent's pending timers, soonest first. */
    async listTimers(ctx: Context, agentId: string): Promise<readonly SchedulingTimer[]> {
        this.#assertAgentId(agentId, "acting agent");
        return await ctx.inTx(async (txCtx) =>
            structuredClone(await this.#readPendingTimers(txCtx, agentId)),
        );
    }

    /** One of an agent's own timers, whatever became of it, while it is still kept. */
    async getTimer(
        ctx: Context,
        agentId: string,
        timerId: string,
    ): Promise<SchedulingTimer | undefined> {
        this.#assertAgentId(agentId, "acting agent");
        this.#assertId(timerId, "timer");
        return await ctx.inTx(async (txCtx) => {
            const timer = await this.#readTimer(txCtx, timerId);
            return timer?.agentId === agentId ? structuredClone(timer) : undefined;
        });
    }

    /** When a pending timer fires next, in the person's local time, and how long that is from now. */
    async timerView(ctx: Context, timer: SchedulingTimer): Promise<SchedulingTimerView> {
        assertSchedulingTimer(timer);
        return {
            timerId: timer.id,
            nextAt: await this.#timeText(ctx, timer.agentId, timer.dueAt),
            nextIn: countdownText(timer.dueAt - this.#now()),
        };
    }

    /** An agent's pending timers as it reads them, soonest first. */
    async listTimerViews(ctx: Context, agentId: string): Promise<SchedulingTimerListEntry[]> {
        const timers = await this.listTimers(ctx, agentId);
        const views: SchedulingTimerListEntry[] = [];
        for (const timer of timers) {
            views.push({ ...(await this.timerView(ctx, timer)), repeats: timer.repeats });
        }
        return views;
    }

    /** Drop every live alarm and wake every suspended wait, for a process that is shutting down. */
    stop(): void {
        this.#refiring.clear();
        for (const id of [...this.#alarms.keys()]) this.#disarm(id);
        this.#suspensions.interruptAll();
    }

    formatWaitForModel(result: SchedulingWaitResult): string {
        assertSchedulingWaitResult(result);
        return waitText(result);
    }

    formatCancellationForModel(result: SchedulingTimerCancellation): string {
        return timerCancellationText(result);
    }

    /**
     * Claim the durable wait, hold the tool call outside every transaction, then settle it.
     *
     * The two transactions are deliberately short and the suspension sits between them: a wait may
     * last a day, and no database write lock survives one.
     */
    async #wait(
        ctx: Context,
        agentId: string,
        requestedId: string | undefined,
        kind: "wait" | "wait_until",
        dueAtFrom: (startedAt: number) => number,
    ): Promise<SchedulingWaitResult> {
        this.#assertAgentId(agentId, "acting agent");
        const id = requestedId ?? this.#newId();
        this.#assertId(id, "wait");
        const claimed = await ctx.inTx(async (txCtx) => {
            const existing = await this.#readWait(txCtx, agentId, id);
            if (existing !== undefined) {
                if (existing.kind !== kind) {
                    throw new Error("That wait identity belongs to another kind of wait.");
                }
                if (existing.status !== "suspended") return structuredClone(existing);
                // The call that owns this wait replayed after a restart, so the interval it
                // started with is live again.
                const resumed: SchedulingWaitingRecord = {
                    ...existing,
                    status: "waiting",
                    updatedAt: Math.max(this.#now(), existing.updatedAt),
                };
                const previousWait = await this.readActiveWait(txCtx, agentId);
                await this.#writeWait(txCtx, resumed);
                await this.#announce(
                    txCtx,
                    this.#event({
                        type: "wait_resumed",
                        agentId,
                        wait: resumed,
                        ...(await this.#waitChange(txCtx, agentId, previousWait)),
                    }),
                );
                return resumed;
            }
            const startedAt = this.#now();
            const claimed: SchedulingWaitingRecord = {
                id,
                agentId,
                kind,
                status: "waiting",
                dueAt: dueAtFrom(startedAt),
                createdAt: startedAt,
                updatedAt: startedAt,
                startedAt,
            };
            const previousWait = await this.readActiveWait(txCtx, agentId);
            await this.#writeWait(txCtx, claimed);
            await this.#announce(
                txCtx,
                this.#event({
                    type: "wait_started",
                    agentId,
                    wait: claimed,
                    ...(await this.#waitChange(txCtx, agentId, previousWait)),
                }),
            );
            return claimed;
        });
        if (claimed.status !== "waiting") return waitResult(claimed);
        const outcome = await this.#suspensions.suspend(agentId, claimed.dueAt, ctx.lifetime);
        // Reloadable tools retain their pending call during daemon shutdown. Leave the owned
        // interval pending too, so replay resumes the original deadline rather than restarting it.
        if (outcome === "interrupted" && shutdown.get(ctx)?.shuttingDown === true) {
            throw new Error("The scheduled wait is suspended while the daemon restarts.");
        }
        // An interruption usually means the call's own lifetime has ended, and agent storage
        // refuses a context whose work is over. Recording how the wait ended belongs to the wait,
        // not to the call that held it, so it is written on the module's own context.
        return await this.#requireOwnContext().inTx(async (txCtx) => {
            const before = await this.#readRequiredWait(txCtx, agentId, id);
            if (!isUnsettled(before)) return waitResult(before);
            return await this.#settleWait(txCtx, before, outcome);
        });
    }

    /** Record how an unsettled wait ended and announce it, inside the caller's transaction. */
    async #settleWait(
        txCtx: Context,
        before: SchedulingWaitingRecord | SchedulingSuspendedRecord,
        outcome: SchedulingSuspensionOutcome,
    ): Promise<SchedulingWaitResult> {
        const finishedAt =
            outcome === "elapsed"
                ? Math.max(this.#now(), before.dueAt)
                : Math.max(this.#now(), before.startedAt);
        const settled: SchedulingWaitRecord = {
            ...before,
            status: outcome,
            updatedAt: finishedAt,
            finishedAt,
            elapsedMs: finishedAt - before.startedAt,
        };
        const previousWait = await this.readActiveWait(txCtx, before.agentId);
        await this.#writeWait(txCtx, settled);
        const result = waitResult(settled);
        await this.#announce(
            txCtx,
            this.#event({
                type: "wait_finished",
                agentId: before.agentId,
                wait: settled,
                result,
                ...(await this.#waitChange(txCtx, before.agentId, previousWait)),
            }),
        );
        return result;
    }

    async #waitChange(
        ctx: Context,
        agentId: string,
        previous: SchedulingWaitInterval | null,
    ): Promise<{ activeWait?: SchedulingWaitInterval | null }> {
        const activeWait = await this.readActiveWait(ctx, agentId);
        return previous?.startedAt === activeWait?.startedAt &&
            previous?.dueAt === activeWait?.dueAt
            ? {}
            : { activeWait };
    }

    /** Suspend every wait of this agent still recorded as waiting, earliest first. */
    async #suspendLeftoverWaits(txCtx: Context, agentId: string): Promise<void> {
        for (;;) {
            const wait = await this.#store.readActiveWait(txCtx, agentId);
            if (wait === undefined) return;
            assertSchedulingWaitRecord(wait);
            const suspended: SchedulingSuspendedRecord = {
                ...wait,
                status: "suspended",
                updatedAt: Math.max(this.#now(), wait.updatedAt),
            };
            await this.#writeWait(txCtx, suspended);
            await this.#announce(
                txCtx,
                this.#event({
                    type: "wait_suspended",
                    agentId,
                    wait: suspended,
                    ...(await this.#waitChange(txCtx, agentId, {
                        startedAt: wait.startedAt,
                        dueAt: wait.dueAt,
                    })),
                }),
            );
        }
    }

    /** Re-arm every timer the previous process left pending, oldest due time first. */
    async #recoverPending(ctx: Context): Promise<void> {
        // Paged on due time and ID together, since many timers may share one due millisecond.
        let after: { readonly dueAt: number; readonly id: string } | undefined;
        for (;;) {
            const pending = await ctx.inTx(
                async (txCtx) =>
                    await this.#store.listPendingTimers(txCtx, {
                        limit: MAX_SCHEDULING_RECOVERY_BATCH,
                        ...(after === undefined ? {} : { after }),
                    }),
            );
            for (const timer of pending) {
                assertSchedulingTimer(timer);
                this.#arm(timer);
            }
            const last = pending.at(-1);
            if (last === undefined || pending.length < MAX_SCHEDULING_RECOVERY_BATCH) return;
            after = { dueAt: last.dueAt, id: last.id };
        }
    }

    /** Hold one alarm per pending timer, replacing any alarm already held for it. */
    #arm(timer: SchedulingTimer): void {
        if (timer.status !== "pending") {
            this.#disarm(timer.id);
            return;
        }
        this.#armAt(timer.id, timer.dueAt);
    }

    /** Try a timer at a moment, whatever its row says; firing reads the row and decides. */
    #armAt(timerId: string, dueAt: number): void {
        this.#disarm(timerId);
        this.#alarms.set(
            timerId,
            new SchedulingAlarm(dueAt, () => {
                this.#alarms.delete(timerId);
                void this.#fire(timerId);
            }),
        );
    }

    #disarm(timerId: string): void {
        this.#alarms.get(timerId)?.cancel();
        this.#alarms.delete(timerId);
    }

    /**
     * Wake the agent a due timer belongs to, and move the timer on, in one transaction.
     *
     * The notice is steered rather than sent: an idle agent starts a turn, a busy one reads it in
     * the turn it is already taking, and a wait it is holding ends. It is accepted in the same
     * transaction that records the firing, so the agent is woken and the timer moved on, or
     * neither. A repeating timer is next due one period after it actually fired, so a daemon that
     * was down through several periods fires it once rather than catching up on each.
     */
    async #fire(timerId: string): Promise<void> {
        // An alarm armed while this timer is still firing, already due, must not be lost: it
        // fires as soon as the current firing is over.
        if (this.#firing.has(timerId)) {
            this.#refiring.add(timerId);
            return;
        }
        this.#firing.add(timerId);
        const ctx = this.#requireOwnContext();
        try {
            await ctx.inTx(async (txCtx) => {
                const due = await this.#readTimer(txCtx, timerId);
                if (due === undefined || due.status !== "pending") return;
                const now = this.#now();
                if (now < due.dueAt) {
                    afterCommit(txCtx, () => {
                        this.#arm(due);
                    });
                    return;
                }
                const agents = this.#requireAgents();
                const config = await agents.config(txCtx, due.agentId);
                if (
                    config === undefined ||
                    Value.Check(archivedAgentMetadataSchema, config.metadata)
                ) {
                    await this.#cancel(txCtx, due);
                    return;
                }
                const at = await this.#timeText(txCtx, due.agentId, now);
                await agents.steer(
                    txCtx,
                    due.agentId,
                    {
                        role: "system",
                        content: [{ type: "text", text: timerFiredText(due.id, at) }],
                    },
                    {
                        id: this.#newId(),
                        metadata: { scheduling: { timerId: due.id } },
                    },
                );
                const after: SchedulingTimer = due.repeats
                    ? {
                          ...due,
                          dueAt: this.#dueAt(now + due.intervalMs),
                          updatedAt: now,
                          lastFiredAt: now,
                      }
                    : { ...due, status: "fired", updatedAt: now, lastFiredAt: now };
                await this.#writeTimer(txCtx, after);
                await this.#announce(
                    txCtx,
                    this.#event({ type: "timer_fired", agentId: due.agentId, timer: after }),
                );
                afterCommit(txCtx, () => {
                    // The notice is in the agent's conversation now, so a wait it holds is over.
                    this.#suspensions.interrupt(due.agentId);
                    this.#arm(after);
                });
            });
        } catch (error: unknown) {
            ctx.log.error({ error, timerId }, "A timer could not fire; it will try again.");
            // Retried without reading the row again, since the database may be what failed. The
            // retry reads it, and one cancelled or fired by then does nothing.
            this.#armAt(timerId, Date.now() + FIRE_RETRY_DELAY);
        } finally {
            this.#firing.delete(timerId);
            if (this.#refiring.delete(timerId)) void this.#fire(timerId);
        }
    }

    /** Cancel a pending timer inside the caller's transaction, and drop its alarm after commit. */
    async #cancel(txCtx: Context, before: SchedulingTimer): Promise<void> {
        const cancelled: SchedulingTimer = {
            ...before,
            status: "cancelled",
            updatedAt: Math.max(this.#now(), before.updatedAt),
        };
        await this.#writeTimer(txCtx, cancelled);
        await this.#announce(
            txCtx,
            this.#event({ type: "timer_cancelled", agentId: before.agentId, timer: cancelled }),
        );
        afterCommit(txCtx, () => {
            this.#disarm(cancelled.id);
        });
    }

    async #cancelAgentTimers(txCtx: Context, agentId: string): Promise<void> {
        for (const timer of await this.#readPendingTimers(txCtx, agentId)) {
            await this.#cancel(txCtx, timer);
        }
    }

    /** A moment in the person's local time, or in UTC without the user environment. */
    async #timeText(ctx: Context, agentId: string, at: number): Promise<string> {
        return (await this.#userEnvironment?.timeForAgent(ctx, agentId, at)) ?? utcTimeText(at);
    }

    async #readWait(
        ctx: Context,
        agentId: string,
        id: string,
    ): Promise<SchedulingWaitRecord | undefined> {
        const wait = await this.#store.readWait(ctx, agentId, id);
        if (wait === undefined) return undefined;
        assertSchedulingWaitRecord(wait);
        if (wait.id !== id || wait.agentId !== agentId) {
            throw new Error("Scheduling store returned a different durable wait identity.");
        }
        return wait;
    }

    async #readRequiredWait(
        ctx: Context,
        agentId: string,
        id: string,
    ): Promise<SchedulingWaitRecord> {
        const wait = await this.#readWait(ctx, agentId, id);
        if (wait === undefined) throw new Error("That durable wait no longer exists.");
        return wait;
    }

    async #writeWait(ctx: Context, wait: SchedulingWaitRecord): Promise<void> {
        assertSchedulingWaitRecord(wait);
        await this.#store.writeWait(ctx, structuredClone(wait));
    }

    async #readTimer(ctx: Context, id: string): Promise<SchedulingTimer | undefined> {
        const timer = await this.#store.readTimer(ctx, id);
        if (timer === undefined) return undefined;
        assertSchedulingTimer(timer);
        if (timer.id !== id) {
            throw new Error("Scheduling store returned a different timer identity.");
        }
        return timer;
    }

    async #readPendingTimers(ctx: Context, agentId: string): Promise<readonly SchedulingTimer[]> {
        const timers = await this.#store.listAgentTimers(ctx, agentId);
        assertSchedulingPendingTimers(agentId, timers);
        return timers;
    }

    async #writeTimer(ctx: Context, timer: SchedulingTimer): Promise<void> {
        assertSchedulingTimer(timer);
        await this.#store.writeTimer(ctx, structuredClone(timer));
    }

    #event(payload: SchedulingEventPayload): SchedulingEvent {
        const event = { ...payload, eventId: randomSchedulingId(), at: this.#now() };
        if (!Value.Check(schedulingEventSchema, event)) {
            throw new Error("Scheduling module created an invalid event.");
        }
        return deepFreeze(structuredClone(event as SchedulingEvent));
    }

    #subscribe(
        listeners: Set<SchedulingEventListener>,
        listener: SchedulingEventListener,
    ): SchedulingUnsubscribe {
        if (!Value.Check(schedulingEventListenerSchema, listener)) {
            throw new Error("A scheduling subscriber must be a function.");
        }
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    }

    async #announce(ctx: Context, event: SchedulingEvent): Promise<void> {
        // A snapshot, so subscribing or unsubscribing from inside a subscriber cannot change who
        // this event goes to.
        for (const listener of [...this.#transactionalListeners]) await listener(ctx, event);
        afterCommit(ctx, (postCommitCtx) => this.#notifyPostCommit(postCommitCtx, event));
    }

    async #notifyPostCommit(ctx: Context, event: SchedulingEvent): Promise<void> {
        for (const listener of [...this.#postCommitListeners]) {
            try {
                await listener(ctx, event);
            } catch (error: unknown) {
                // Nothing here can undo a scheduling change the database has already committed,
                // and one failing subscriber must not hide the event from the rest.
                ctx.log.error(
                    { error, eventId: event.eventId, type: event.type },
                    "A scheduling subscriber failed after the change was committed.",
                );
            }
        }
    }

    #dueFromDuration(now: number, amount: number): number {
        if (amount > MAX_SCHEDULING_WAIT_DURATION) {
            throw new Error(
                `That is longer than the ${humanDuration(MAX_SCHEDULING_WAIT_DURATION)} limit.`,
            );
        }
        return this.#dueAt(now + amount);
    }

    #dueFromInstant(now: number, requested: number): number {
        const dueAt = Math.max(now, requested);
        if (dueAt - now > MAX_SCHEDULING_WAIT_DURATION) {
            throw new Error(
                `That is further away than the ${humanDuration(MAX_SCHEDULING_WAIT_DURATION)} limit.`,
            );
        }
        return this.#dueAt(dueAt);
    }

    #dueAt(value: number): number {
        if (!Value.Check(schedulingTimestampSchema, value)) {
            throw new Error("That resolves to a time scheduling cannot represent.");
        }
        return value;
    }

    #now(): number {
        const now = Date.now();
        if (!Value.Check(schedulingTimestampSchema, now)) {
            throw new Error("The clock returned a time scheduling cannot represent.");
        }
        return now;
    }

    #newId(): string {
        return randomSchedulingId();
    }

    #requireAgents(): AgentSystemRef {
        if (this.#agents === undefined) {
            throw new Error("Scheduling has not been started by an agent system yet.");
        }
        return this.#agents;
    }

    #requireOwnContext(): Context {
        if (this.#ownCtx === undefined) {
            throw new Error("Scheduling has not been started by an agent system yet.");
        }
        return this.#ownCtx;
    }

    #assertAgentId(value: unknown, label: string): asserts value is string {
        if (!Value.Check(schedulingAgentIdSchema, value)) {
            throw new Error(`The ${label} ID is not a valid agent identity.`);
        }
    }

    #assertId(value: unknown, label: string): asserts value is string {
        if (!Value.Check(schedulingTimerIdSchema, value)) {
            throw new Error(`The ${label} ID is not a valid scheduling identity.`);
        }
    }

    #assertInput(schema: TSchema, value: unknown, label: string): void {
        if (!Value.Check(schema, value)) throw new Error(`The ${label} is invalid.`);
    }
}

type SchedulingEventPayload =
    | {
          readonly type: "wait_started";
          readonly agentId: string;
          readonly wait: SchedulingWaitRecord;
          readonly activeWait?: SchedulingWaitInterval | null;
      }
    | {
          readonly type: "wait_suspended";
          readonly agentId: string;
          readonly wait: SchedulingSuspendedRecord;
          readonly activeWait?: SchedulingWaitInterval | null;
      }
    | {
          readonly type: "wait_resumed";
          readonly agentId: string;
          readonly wait: SchedulingWaitingRecord;
          readonly activeWait?: SchedulingWaitInterval | null;
      }
    | {
          readonly type: "wait_finished";
          readonly agentId: string;
          readonly wait: SchedulingWaitRecord;
          readonly result: SchedulingWaitResult;
          readonly activeWait?: SchedulingWaitInterval | null;
      }
    | {
          readonly type: "timer_set" | "timer_cancelled" | "timer_fired";
          readonly agentId: string;
          readonly timer: SchedulingTimer;
      };

/** Whether a wait has yet to record how it ended. */
function isUnsettled(
    wait: SchedulingWaitRecord,
): wait is SchedulingWaitingRecord | SchedulingSuspendedRecord {
    return wait.status === "waiting" || wait.status === "suspended";
}

function waitResult(wait: SchedulingWaitRecord): SchedulingWaitResult {
    if (isUnsettled(wait)) throw new Error("An unsettled wait has no final result.");
    const result: SchedulingWaitResult = {
        waitId: wait.id,
        agentId: wait.agentId,
        outcome: wait.status,
        kind: wait.kind,
        dueAt: wait.dueAt,
        startedAt: wait.startedAt,
        endedAt: wait.finishedAt,
        elapsedMs: wait.elapsedMs,
    };
    assertSchedulingWaitResult(result);
    return result;
}

/** A cuid2-shaped identity, which is what Agent Base accepts as a message ID. */
function randomSchedulingId(): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(23));
    let id = "s";
    for (const byte of bytes) id += alphabet[byte % alphabet.length];
    return id;
}

function deepFreeze<ValueType>(value: ValueType): ValueType {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    return Object.freeze(value);
}
