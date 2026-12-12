import { sql } from "drizzle-orm";

import {
    agentId as agentRunningInside,
    agentDatabaseRun,
    type AgentModule,
    type AgentModuleHooks,
    type AgentSystemRef,
} from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import { afterCommit, type Context } from "@steve.kite/stdlib";

import {
    goalEventListenerSchema,
    goalEventSchema,
    type GoalEvent,
    type GoalEventListener,
    type GoalUnsubscribe,
} from "./GoalEvent.js";
import {
    clearGoal as clearStoredGoal,
    GOAL_FAILURE_COUNT_KEY,
    GOAL_LIFECYCLE_KEY,
    readGoal,
    readGoalAuthoritativeState,
    writeGoal,
    writeGoalLifecycle,
} from "./impl/goalState.js";
import { goalKV } from "./impl/goalKV.js";
import { normalizeGoalObjective } from "./impl/normalizeGoalObjective.js";
import {
    goalAgentIdSchema,
    goalOperationIdSchema,
    goalStatusSchema,
    goalTimestampSchema,
    type GoalStatus,
    type SessionGoal,
} from "./SessionGoal.js";
export { FAILED_TURNS_BEFORE_BLOCKED } from "./SessionGoal.js";

interface GoalActivation {
    readonly goal: SessionGoal;
    readonly lifecycleId: string;
}

/** Durable goals for module callers. Stored objectives never start or interrupt agent work. */
export class GoalModule implements AgentModule {
    readonly name = "goal";
    readonly migrations = [
        [
            "001-goal-state",
            async (ctx: Context): Promise<void> => {
                await agentDatabaseRun(
                    ctx.db,
                    sql`CREATE TABLE IF NOT EXISTS happy_agent_goal_state (
                        agent_id TEXT NOT NULL,
                        state_key TEXT NOT NULL,
                        value_json TEXT NOT NULL,
                        PRIMARY KEY (agent_id, state_key)
                    )`,
                );
            },
        ],
    ] as const;

    /** Subscribers taken after construction, inside and after the committing transaction. */
    readonly #transactionalListeners = new Set<GoalEventListener>();
    readonly #postCommitListeners = new Set<GoalEventListener>();

    readonly #mutations = new Map<string, Promise<void>>();
    /** Subscribe inside the committing transaction; throwing there rolls the mutation back. */
    onEventTransactional(listener: GoalEventListener): GoalUnsubscribe {
        return this.#subscribe(this.#transactionalListeners, listener);
    }

    /** Subscribe after the outer transaction commits; a failure there cannot undo the change. */
    onEvent(listener: GoalEventListener): GoalUnsubscribe {
        return this.#subscribe(this.#postCommitListeners, listener);
    }

    readonly beforeStart = (_ctx: Context, _agents: AgentSystemRef): AgentModuleHooks => ({});

    async goal(ctx: Context, agentId: string): Promise<SessionGoal | undefined> {
        this.#assertAgentId(agentId);
        return await readGoal(ctx, goalKV(agentId), agentId);
    }

    async setGoal(ctx: Context, agentId: string, objective: string): Promise<SessionGoal>;
    async setGoal(
        ctx: Context,
        agentId: string,
        objective: string,
        lifecycleId: string,
    ): Promise<GoalActivation>;
    async setGoal(
        ctx: Context,
        agentId: string,
        objective: string,
        lifecycleId?: string,
    ): Promise<SessionGoal | GoalActivation> {
        const activation = await this.#mutate(
            ctx,
            agentId,
            async (txCtx) => await this.#setGoal(txCtx, agentId, objective, lifecycleId),
        );
        return lifecycleId === undefined ? activation.goal : activation;
    }

    async changeGoalStatus(
        ctx: Context,
        agentId: string,
        status: GoalStatus,
    ): Promise<SessionGoal> {
        return await this.#mutate(
            ctx,
            agentId,
            async (txCtx) => await this.#changeGoalStatus(txCtx, agentId, status),
        );
    }

    async clearGoal(ctx: Context, agentId: string): Promise<boolean> {
        return await this.#mutate(
            ctx,
            agentId,
            async (txCtx) => await this.#clearGoal(txCtx, agentId),
        );
    }

    /**
     * Run one public goal mutation for an agent at a time.
     *
     * Each mutation reads the current goal and then writes a decision derived from it, so two
     * overlapping callers would otherwise both read "no goal" and both create one. Queuing them
     * makes the second caller observe the first caller's committed goal, which is what turns a
     * competing objective into a clear rejection and an identical retry into the same goal.
     */
    async #mutate<Result>(
        ctx: Context,
        agentId: string,
        work: (txCtx: Context) => Promise<Result>,
    ): Promise<Result> {
        const previous = this.#mutations.get(agentId) ?? Promise.resolve();
        const run = previous.then(async () => await ctx.inTx(work));
        const settled = run.then(
            () => undefined,
            () => undefined,
        );
        this.#mutations.set(agentId, settled);
        try {
            return await run;
        } finally {
            if (this.#mutations.get(agentId) === settled) this.#mutations.delete(agentId);
        }
    }

    async #setGoal(
        ctx: Context,
        agentId: string,
        objective: string,
        requestedLifecycleId: string | undefined,
    ): Promise<GoalActivation> {
        this.#assertAgentId(agentId);
        const normalized = normalizeGoalObjective(objective);
        if (
            requestedLifecycleId !== undefined &&
            !Value.Check(goalOperationIdSchema, requestedLifecycleId)
        ) {
            throw new Error("Goal lifecycle ID is invalid.");
        }
        const kv = goalKV(agentId);
        const state = await readGoalAuthoritativeState(ctx, kv, agentId);
        const existing = state.goal;
        if (existing !== undefined && existing.status !== "complete") {
            if (existing.status === "active" && existing.objective === normalized) {
                const lifecycle = state.lifecycle;
                if (lifecycle === undefined) {
                    throw new Error("An active Goal requires its exact lifecycle sidecar.");
                }
                return {
                    goal: structuredClone(existing),
                    lifecycleId: lifecycle.id,
                };
            }
            throw new Error(
                "This agent already has an unfinished goal. Complete or clear it before starting another.",
            );
        }
        const external = agentRunningInside(ctx) !== agentId;
        const lifecycleId = requestedLifecycleId ?? this.#newId();
        const at = this.#now();
        const goal: SessionGoal = {
            createdAt: at,
            objective: normalized,
            status: "active",
            updatedAt: at,
        };
        await writeGoal(ctx, kv, goal);
        await this.#activate(ctx, kv, lifecycleId, goal, external);
        await this.#publishEvent(ctx, this.#event({ type: "goal_set", agentId, goal }));
        return { goal: structuredClone(goal), lifecycleId };
    }

    async #changeGoalStatus(
        ctx: Context,
        agentId: string,
        status: GoalStatus,
    ): Promise<SessionGoal> {
        this.#assertAgentId(agentId);
        this.#assertStatus(status);
        const kv = goalKV(agentId);
        const state = await readGoalAuthoritativeState(ctx, kv, agentId);
        const existing = state.goal;
        if (existing === undefined) throw new Error("This agent does not have a goal.");
        if (existing.status === "complete" && status === "active") {
            throw new Error("A completed goal cannot be resumed. Start a new goal instead.");
        }
        if (existing.status === status) {
            return structuredClone(existing);
        }
        const external = agentRunningInside(ctx) !== agentId;
        const goal: SessionGoal = {
            ...existing,
            status,
            updatedAt: this.#now(),
        };
        await writeGoal(ctx, kv, goal);
        if (status === "active") {
            const lifecycleId = this.#newId();
            await this.#activate(ctx, kv, lifecycleId, goal, external);
        } else {
            await this.#deactivate(ctx, kv);
        }
        await this.#publishEvent(
            ctx,
            this.#event({
                type: "goal_status_changed",
                agentId,
                goal,
            }),
        );
        return structuredClone(goal);
    }

    async #clearGoal(ctx: Context, agentId: string): Promise<boolean> {
        this.#assertAgentId(agentId);
        const kv = goalKV(agentId);
        const state = await readGoalAuthoritativeState(ctx, kv, agentId);
        const cleared = state.goal !== undefined;
        if (cleared) {
            await clearStoredGoal(ctx, kv);
            await this.#deactivate(ctx, kv);
            await this.#publishEvent(ctx, this.#event({ type: "goal_cleared", agentId }));
        }
        return cleared;
    }

    async #activate(
        ctx: Context,
        kv: ReturnType<typeof goalKV>,
        lifecycleId: string,
        goal: SessionGoal,
        external: boolean,
    ): Promise<void> {
        await writeGoalLifecycle(ctx, kv, {
            activation: external ? "external" : "agent",
            id: lifecycleId,
            goal: structuredClone(goal),
        });
        await kv.delete(ctx, GOAL_FAILURE_COUNT_KEY);
    }

    async #deactivate(ctx: Context, kv: ReturnType<typeof goalKV>): Promise<void> {
        await kv.delete(ctx, GOAL_LIFECYCLE_KEY);
        await kv.delete(ctx, GOAL_FAILURE_COUNT_KEY);
    }

    #subscribe(listeners: Set<GoalEventListener>, listener: GoalEventListener): GoalUnsubscribe {
        if (!Value.Check(goalEventListenerSchema, listener)) {
            throw new Error("A goal subscriber must be a function.");
        }
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    }

    async #publishEvent(ctx: Context, event: GoalEvent): Promise<void> {
        // A snapshot, so subscribing or unsubscribing from inside a subscriber cannot change who
        // this event goes to.
        for (const listener of [...this.#transactionalListeners]) await listener(ctx, event);
        afterCommit(ctx, (postCommitCtx) => this.#notifyPostCommit(postCommitCtx, event));
    }

    #event(
        payload:
            | { readonly type: "goal_set"; readonly agentId: string; readonly goal: SessionGoal }
            | {
                  readonly type: "goal_status_changed";
                  readonly agentId: string;
                  readonly goal: SessionGoal;
              }
            | { readonly type: "goal_cleared"; readonly agentId: string },
    ): GoalEvent {
        const event = { ...payload, eventId: this.#newId(), at: this.#now() } as unknown;
        if (!Value.Check(goalEventSchema, event)) throw new Error("Goal event is invalid.");
        return deepFreeze(structuredClone(event) as GoalEvent);
    }

    #newId(): string {
        const id = globalThis.crypto.randomUUID();
        if (!Value.Check(goalOperationIdSchema, id)) {
            throw new Error("Goal minted an identity it cannot represent.");
        }
        return id;
    }

    #now(): number {
        const now = Date.now();
        if (!Value.Check(goalTimestampSchema, now)) {
            throw new Error("The clock returned a time Goal cannot represent.");
        }
        return now;
    }

    async #notifyPostCommit(ctx: Context, event: GoalEvent): Promise<void> {
        for (const listener of [...this.#postCommitListeners]) {
            try {
                await listener(ctx, event);
            } catch (error: unknown) {
                ctx.log.error(
                    { error, eventId: event.eventId, type: event.type },
                    "A goal subscriber failed after the change was committed.",
                );
            }
        }
    }

    #assertAgentId(agentId: string): void {
        if (!Value.Check(goalAgentIdSchema, agentId)) throw new Error("Goal agent ID is invalid.");
    }

    #assertStatus(status: string): asserts status is GoalStatus {
        if (!Value.Check(goalStatusSchema, status)) throw new Error("Goal status is invalid.");
    }
}

function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    return Object.freeze(value);
}
