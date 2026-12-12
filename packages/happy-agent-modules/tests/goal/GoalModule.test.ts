import { sql } from "drizzle-orm";
import { agentDatabaseRows } from "@slopus/happy-agent-base";
import { describe, expect, it } from "vitest";

import { GoalModule } from "../../sources/goal/GoalModule.js";
import { moduleDatabase } from "../support/moduleDatabase.js";
import { resolveModuleHooks } from "../support/moduleHooks.js";
import { recordingAgents } from "./recordingAgents.js";

function goalTestModule(name: string) {
    let rejectStatusChange = false;
    const module = new GoalModule();
    module.onEventTransactional((_ctx, event) => {
        if (rejectStatusChange && event.type === "goal_status_changed") {
            throw new Error("reject status change");
        }
    });
    const database = moduleDatabase(module.migrations, name);
    return {
        database,
        module,
        rejectStatusChanges: () => {
            rejectStatusChange = true;
        },
    };
}

describe("GoalModule", () => {
    it("uses ctx.db and rolls back a rejected multi-step public mutation", async () => {
        const test = goalTestModule("goal-state-test");
        await test.database.ready;
        const agents = recordingAgents();
        test.module.beforeStart(test.database.context, agents.ref);
        try {
            const before = Date.now();
            const goal = await test.module.setGoal(test.database.context, "agent-a", "  ship it  ");
            expect(goal).toMatchObject({ objective: "ship it", status: "active" });
            expect(goal.createdAt).toBeGreaterThanOrEqual(before);
            expect(goal.updatedAt).toBe(goal.createdAt);
            test.rejectStatusChanges();
            await expect(
                test.module.changeGoalStatus(test.database.context, "agent-a", "complete"),
            ).rejects.toThrow("reject status change");
            await expect(test.module.goal(test.database.context, "agent-a")).resolves.toMatchObject(
                { status: "active" },
            );

            await expect(test.module.clearGoal(test.database.context, "agent-a")).resolves.toBe(
                true,
            );

            const rows = await agentDatabaseRows<{ state_key: string }>(
                test.database.database,
                sql`SELECT state_key FROM happy_agent_goal_state ORDER BY state_key`,
            );
            expect(rows).toEqual([]);
        } finally {
            test.database.close();
        }
    });

    it("preserves caller-supplied lifecycle identity without exposing tools or continuing work", async () => {
        const test = goalTestModule("goal-transactional-tool-test");
        await test.database.ready;
        const agents = recordingAgents();
        const hooks = await resolveModuleHooks(test.database.context, test.module, agents.ref);
        try {
            const activation = await test.module.setGoal(
                test.database.context,
                "agent-tool",
                "ship it",
                "call-cuid2",
            );

            expect(activation.goal.status).toBe("active");
            expect(activation.lifecycleId).toBe("call-cuid2");
            const rows = await agentDatabaseRows<{ value_json: string }>(
                test.database.database,
                sql`SELECT value_json
                    FROM happy_agent_goal_state
                    WHERE agent_id = ${"agent-tool"} AND state_key = ${"lifecycle"}`,
            );
            expect(JSON.parse(rows[0]?.value_json ?? "null")).toMatchObject({
                id: "call-cuid2",
            });
            expect(hooks.tools).toBeUndefined();
            expect(hooks.afterAgentLoop).toBeUndefined();
            await test.module.changeGoalStatus(test.database.context, "agent-tool", "paused");
            await test.module.changeGoalStatus(test.database.context, "agent-tool", "active");
            await test.module.clearGoal(test.database.context, "agent-tool");
            expect(agents.wakes).toEqual([]);
            expect(agents.aborts).toEqual([]);
        } finally {
            test.database.close();
        }
    });

    it("does not resume a completed goal", async () => {
        const test = goalTestModule("goal-completed-resume-test");
        await test.database.ready;
        const agents = recordingAgents();
        test.module.beforeStart(test.database.context, agents.ref);
        try {
            await test.module.setGoal(test.database.context, "agent-complete", "ship it");
            await test.module.changeGoalStatus(test.database.context, "agent-complete", "complete");

            await expect(
                test.module.changeGoalStatus(test.database.context, "agent-complete", "active"),
            ).rejects.toThrow("A completed goal cannot be resumed. Start a new goal instead.");
            await expect(
                test.module.goal(test.database.context, "agent-complete"),
            ).resolves.toMatchObject({ status: "complete" });
        } finally {
            test.database.close();
        }
    });

    it("keeps one agent's goal entirely separate from another's", async () => {
        const test = goalTestModule("goal-agent-scope-test");
        await test.database.ready;
        const agents = recordingAgents();
        test.module.beforeStart(test.database.context, agents.ref);
        try {
            await test.module.setGoal(test.database.context, "agent-one", "first");
            await test.module.setGoal(test.database.context, "agent-two", "second");

            await expect(
                test.module.goal(test.database.context, "agent-one"),
            ).resolves.toMatchObject({ objective: "first", status: "active" });
            await expect(
                test.module.goal(test.database.context, "agent-two"),
            ).resolves.toMatchObject({ objective: "second", status: "active" });

            await test.module.clearGoal(test.database.context, "agent-one");
            await expect(
                test.module.goal(test.database.context, "agent-one"),
            ).resolves.toBeUndefined();
            await expect(
                test.module.goal(test.database.context, "agent-two"),
            ).resolves.toMatchObject({ objective: "second" });
        } finally {
            test.database.close();
        }
    });
});
