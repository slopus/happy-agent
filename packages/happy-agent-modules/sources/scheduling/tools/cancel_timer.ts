import { defineAgentTool } from "@slopus/happy-agent-base";

import type { SchedulingModule } from "../SchedulingModule.js";
import { SCHEDULING_CAPABILITY } from "../schedulingFormat.js";
import {
    schedulingCancelTimerInputSchema,
    schedulingTimerCancellationSchema,
    type SchedulingCancelTimerInput,
} from "../Scheduling.js";

export function cancelTimerTool(scheduling: SchedulingModule, agentId: string) {
    return defineAgentTool({
        name: "cancel_timer",
        defer: true,
        capabilities: [SCHEDULING_CAPABILITY],
        searchKeywords: ["stop timer", "cancel reminder", "stop repeating"],
        description: "Cancel one of your timers by its ID, so it never fires again.",
        parameters: schedulingCancelTimerInputSchema,
        returnType: schedulingTimerCancellationSchema,
        durable: true,
        shouldReviewInAutoMode: () => false,
        autoReview: "never",
        execute: async (ctx, input: SchedulingCancelTimerInput) =>
            await scheduling.cancelTimer(ctx, agentId, input),
        toLLM: (result) => [{ type: "text", text: scheduling.formatCancellationForModel(result) }],
    });
}
