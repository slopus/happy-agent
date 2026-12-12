import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { AgentModuleHooks } from "@slopus/happy-agent-base";

// Codex's persistent_turn_budget rolls a 24-hour window forward every 12 hours. A reminder
// can only accompany a request the agent already owes. Nothing here schedules another turn.
const HOUR = 60 * 60 * 1000;
const BUDGET = 24 * HOUR;
const REFRESH = 12 * HOUR;
const ACTIVE = "persistentMode";
const CLOCK = "persistentClock";
const clockSchema = Type.Object({ deadline: Type.Integer(), remindedAt: Type.Integer() });

const guidance = `Persistent mode is on for GPT-6.3 Astra. Work through the user's request to a verified result. On difficult tasks, check assumptions, try a different approach when progress stalls, and follow through on useful next steps within scope. Before finishing, review the requested outcome and verify your work. Respect the user's limits, permission boundaries and stop requests. Finish promptly when done or genuinely blocked, and explain any remaining blocker. The rolling time budget is available if needed. Never wait or invent work to fill it.`;

export const persistentModeNotifications: NonNullable<
    AgentModuleHooks["systemNotificationsTransact"]
> = async (ctx, scope, boundary) => {
    if (boundary.type !== "inference") return;
    const { agent, historyKV, runKV } = scope;
    const active = agent.model === "openai/gpt-6.3-astra" && agent.effort === "persistent";
    const told = (await historyKV.read(ctx, ACTIVE)) === true;
    if (!active) {
        if (!told) return;
        await historyKV.delete(ctx, ACTIVE);
        await runKV.delete(ctx, CLOCK);
        return [
            {
                role: "system",
                content: [
                    {
                        type: "text",
                        text: "Persistent mode is off. Disregard its previous guidance and time budget.",
                    },
                ],
            },
        ];
    }

    // Compaction clears the notice alongside the history it describes. Preserve the clock
    // through compaction and process restarts, but start a fresh budget after settlement.
    const now = Date.now();
    const stored = await runKV.read(ctx, CLOCK);
    const clock = Value.Check(clockSchema, stored) ? stored : undefined;
    const renew = clock === undefined || now >= clock.deadline - REFRESH;
    if (told && !renew && now - clock.remindedAt < HOUR) return;
    const deadline = renew ? now + BUDGET : clock.deadline;
    await runKV.write(ctx, CLOCK, { deadline, remindedAt: now });
    if (!told) await historyKV.write(ctx, ACTIVE, true);
    const reminder = `Persistent mode time check. Current time ${new Date(now).toISOString()}. Rolling working deadline ${new Date(deadline).toISOString()}.`;
    const text = told ? reminder : `${guidance}\n\n${reminder}`;
    return [{ role: "system", content: [{ type: "text", text }] }];
};
