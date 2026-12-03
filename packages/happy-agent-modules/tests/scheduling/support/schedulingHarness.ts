import type { AgentModuleHooks, AgentSystemRef } from "@slopus/happy-agent-base";
import { vi } from "vitest";

import type { SchedulingEventListener } from "../../../sources/scheduling/SchedulingEvent.js";
import { SchedulingModule } from "../../../sources/scheduling/SchedulingModule.js";
import type { UserEnvironmentModule } from "../../../sources/userEnvironment/index.js";
import { moduleDatabase, type ModuleDatabase } from "../../support/moduleDatabase.js";
import { resolveModuleHooks } from "../../support/moduleHooks.js";

/** The moment every scheduling test starts from, so due times are exact numbers to assert on. */
export const START_TIME = 1_000;

/** One notice the fake collection was asked to steer into an agent. */
export interface SteeredMessage {
    readonly agentId: string;
    readonly role: string;
    readonly text: string;
    readonly id: string | undefined;
    readonly metadata: Record<string, unknown> | undefined;
}

/**
 * Put time under the test's control.
 *
 * Scheduling reads the clock and holds its timers itself, so the only way to move its time is to
 * move the process's: fake timers advance `Date.now` and fire `setTimeout` together, which is
 * exactly the relationship the module relies on.
 */
export function useSchedulingClock(): void {
    vi.useFakeTimers({ now: START_TIME });
}

/** Move the clock forward, firing everything that becomes due on the way. */
export async function advance(milliseconds: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(milliseconds);
    await settle();
}

/** Let every already-resolved promise run, without moving the clock. */
export async function settle(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
}

/** How many alarms scheduling is currently holding. */
export function armedAlarms(): number {
    return vi.getTimerCount();
}

/** A stand-in for the agent collection: it records steered notices and answers about agents. */
export class TestAgents {
    readonly steered: SteeredMessage[] = [];
    readonly #parents: Map<string, string | null>;
    readonly #archived = new Set<string>();
    readonly #missing = new Set<string>();
    #failure: string | undefined;
    #beforeSteer: (() => void) | undefined;

    constructor(parents: Readonly<Record<string, string | null>> = {}) {
        this.#parents = new Map(Object.entries(parents));
    }

    failNextSteers(reason: string | undefined): void {
        this.#failure = reason;
    }

    /** Run something inside the next steer's transaction, before it succeeds or fails. */
    beforeNextSteer(action: () => void): void {
        this.#beforeSteer = action;
    }

    archive(agentId: string): void {
        this.#archived.add(agentId);
    }

    remove(agentId: string): void {
        this.#missing.add(agentId);
    }

    async parentOf(_ctx: unknown, agentId: string): Promise<string | null> {
        return this.#parents.get(agentId) ?? null;
    }

    async config(
        _ctx: unknown,
        agentId: string,
    ): Promise<{ readonly metadata: Record<string, unknown> } | undefined> {
        if (this.#missing.has(agentId)) return undefined;
        return { metadata: this.#archived.has(agentId) ? { archivedAt: 1 } : {} };
    }

    async steer(
        _ctx: unknown,
        agentId: string,
        message: { readonly role: string; readonly content: readonly { readonly text?: string }[] },
        options?: { readonly id?: string; readonly metadata?: Record<string, unknown> },
    ): Promise<{ readonly id: string | undefined }> {
        const before = this.#beforeSteer;
        this.#beforeSteer = undefined;
        before?.();
        if (this.#failure !== undefined) throw new Error(this.#failure);
        this.steered.push({
            agentId,
            role: message.role,
            text: message.content.map((block) => block.text ?? "").join(""),
            id: options?.id,
            metadata: options?.metadata,
        });
        return { id: options?.id };
    }

    get ref(): AgentSystemRef {
        return this as unknown as AgentSystemRef;
    }
}

export interface SchedulingHarness {
    readonly agents: TestAgents;
    readonly database: ModuleDatabase;
    readonly hooks: AgentModuleHooks;
    readonly module: SchedulingModule;
    readonly close: () => void;
}

export interface SchedulingHarnessOptions {
    readonly agents?: TestAgents;
    readonly database?: ModuleDatabase;
    /** Subscribed before the module starts, so it also sees what startup recovery announces. */
    readonly listener?: SchedulingEventListener;
    /** Stop after beforeStart, as the system does until the agent collection is open. */
    readonly beforeStartOnly?: boolean;
    /** Where the person's time zone comes from; without it timers write their times in UTC. */
    readonly userEnvironment?: UserEnvironmentModule;
}

/**
 * A started scheduling module over a real SQLite database, with delivery in hand. It is started as
 * the system starts it: `beforeStart`, then `afterStart` once the agent collection is open.
 */
export async function schedulingHarness(
    name: string,
    options: SchedulingHarnessOptions = {},
): Promise<SchedulingHarness> {
    const agents = options.agents ?? new TestAgents();
    const module = new SchedulingModule(options.userEnvironment);
    if (options.listener !== undefined) module.onEventTransactional(options.listener);
    const database = options.database ?? moduleDatabase(module.migrations, name);
    await database.ready;
    const hooks = await resolveModuleHooks(database.context, module, agents.ref);
    if (options.beforeStartOnly !== true) await hooks.afterStart?.(database.context, agents.ref);
    return {
        agents,
        database,
        hooks,
        module,
        close: () => {
            module.stop();
            if (options.database === undefined) database.close();
        },
    };
}
