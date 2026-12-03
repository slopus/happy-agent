import { Type } from "@sinclair/typebox";
import { defineAgentTool } from "@slopus/happy-agent-base";

import type { SchedulingModule } from "../SchedulingModule.js";
import { SCHEDULING_CAPABILITY } from "../schedulingFormat.js";
import { schedulingTimerListSchema } from "../Scheduling.js";

export function listTimersTool(scheduling: SchedulingModule, agentId: string) {
    return defineAgentTool({
        name: "list_timers",
        defer: true,
        capabilities: [SCHEDULING_CAPABILITY],
        searchKeywords: ["pending timers", "my reminders", "when do I wake"],
        description:
            "List your pending timers, soonest first: each one's ID, when it fires next in the user's time, how long until then, and whether it repeats.",
        parameters: Type.Object({}, { additionalProperties: false }),
        returnType: schedulingTimerListSchema,
        durable: true,
        reloadable: true,
        shouldReviewInAutoMode: () => false,
        autoReview: "never",
        execute: async (ctx) => await scheduling.listTimerViews(ctx, agentId),
        toLLM: (timers) => [{ type: "text", text: JSON.stringify(timers) }],
    });
}
