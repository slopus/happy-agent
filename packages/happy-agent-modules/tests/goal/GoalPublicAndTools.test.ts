import { withAgentContext } from "@slopus/happy-agent-base";
import { describe, expect, it } from "vitest";
import type { Context } from "@steve.kite/stdlib";

import { GoalModule } from "../../sources/goal/GoalModule.js";
import { moduleDatabase } from "../support/moduleDatabase.js";
import { recordingAgents } from "./recordingAgents.js";

function ownerContext(context: Context, agentId: string): Context {
    return withAgentContext(context, {
        id: agentId,
        provider: "scripted",
        permissionMode: "auto",
    });
}

describe("Goal public API", () => {
    it("keeps normalized identical mutations idempotent and emits no duplicate events", async () => {
        const events: string[] = [];
        const module = new GoalModule();
        module.onEventTransactional((_ctx, event) => {
            events.push(event.type);
        });
        const database = moduleDatabase(module.migrations, "goal-public-idempotency-test");
        await database.ready;
        const agents = recordingAgents();
        module.beforeStart(database.context, agents.ref);
        const ctx = ownerContext(database.context, "agent-a");
        try {
            const first = await module.setGoal(ctx, "agent-a", "  ship it  ");
            const second = await module.setGoal(ctx, "agent-a", "ship it");
            expect(second).toEqual(first);
            expect(events).toEqual(["goal_set"]);

            await expect(module.changeGoalStatus(ctx, "agent-a", "active")).resolves.toEqual(first);
            expect(events).toEqual(["goal_set"]);

            await expect(module.clearGoal(ctx, "agent-a")).resolves.toBe(true);
            await expect(module.clearGoal(ctx, "agent-a")).resolves.toBe(false);
            expect(events).toEqual(["goal_set", "goal_cleared"]);
        } finally {
            database.close();
        }
    });

    it("rejects replacing an unfinished goal but permits a new goal after completion", async () => {
        const module = new GoalModule();
        const database = moduleDatabase(module.migrations, "goal-public-transitions-test");
        await database.ready;
        const agents = recordingAgents();
        module.beforeStart(database.context, agents.ref);
        const ctx = ownerContext(database.context, "agent-a");
        try {
            await module.setGoal(ctx, "agent-a", "first");
            await expect(module.setGoal(ctx, "agent-a", "different")).rejects.toThrow(
                "already has an unfinished goal",
            );
            await module.changeGoalStatus(ctx, "agent-a", "complete");
            await expect(module.setGoal(ctx, "agent-a", "second")).resolves.toMatchObject({
                objective: "second",
                status: "active",
            });
        } finally {
            database.close();
        }
    });
});
