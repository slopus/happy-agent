import { defineAgentTool } from "@slopus/happy-agent-base";

import type { SchedulingModule } from "../SchedulingModule.js";
import { SCHEDULING_CAPABILITY } from "../schedulingFormat.js";
import {
    schedulingTimerToolInputSchema,
    schedulingTimerViewSchema,
    type SchedulingTimerToolInput,
} from "../Scheduling.js";

export function setTimerTool(scheduling: SchedulingModule, agentId: string) {
    return defineAgentTool({
        name: "set_timer",
        defer: true,
        capabilities: [SCHEDULING_CAPABILITY],
        searchKeywords: ["timer", "reminder", "wake me later", "periodic check", "repeat"],
        description:
            "Set a timer for yourself. When it fires, a notice wakes you: it starts a turn if you are idle, joins your turn if you are working, and ends a `wait`. Give `in` in seconds, minutes, hours, or days, as fields or as text such as '30m' or '1h 30m', up to 24 hours. With `repeats: true` it fires again every `in`, at least 1 minute apart, until you cancel it. Timers survive a restart. Returns the timer ID, when it fires next in the user's time, and how long until then.",
        parameters: schedulingTimerToolInputSchema,
        returnType: schedulingTimerViewSchema,
        durable: true,
        shouldReviewInAutoMode: () => false,
        autoReview: "never",
        execute: async (ctx, input: SchedulingTimerToolInput, call) =>
            await scheduling.timerView(
                ctx,
                await scheduling.setTimer(ctx, agentId, { ...input, id: call.id }),
            ),
        toLLM: (view) => [{ type: "text", text: JSON.stringify(view) }],
    });
}
