import { type SchedulingTimerCancellation, type SchedulingWaitResult } from "./Scheduling.js";
import { humanDuration } from "./schedulingTime.js";

/** What every scheduling tool adds to an agent's list of capabilities. */
export const SCHEDULING_CAPABILITY = "Wait, and set durable timers that wake the agent later.";

/** What the model is told when a wait ends. A wait ID means nothing to it, so it never appears. */
export function waitText(result: SchedulingWaitResult): string {
    const elapsed = humanDuration(result.elapsedMs);
    return result.outcome === "interrupted"
        ? `The wait ended early because a new message arrived after ${elapsed}.`
        : `The wait finished after ${elapsed}.`;
}

/** What the model is told after asking to cancel a timer. */
export function timerCancellationText(result: SchedulingTimerCancellation): string {
    if (result.cancelled) return `Timer ${result.timerId} is cancelled.`;
    return result.status === "fired"
        ? `Timer ${result.timerId} already fired; there was nothing to cancel.`
        : `Timer ${result.timerId} was already cancelled.`;
}

/** What an agent is told when one of its timers fires. */
export function timerFiredText(timerId: string, at: string): string {
    return `⏰ Timer ${timerId} fired at ${at}`;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * A moment in UTC, written the way the user environment writes a local time:
 * `Thursday 2026-12-03 17:00 (UTC)`. It is used only when no user environment is known.
 */
export function utcTimeText(at: number): string {
    const date = new Date(at);
    const iso = date.toISOString();
    return `${DAYS[date.getUTCDay()]} ${iso.slice(0, 10)} ${iso.slice(11, 16)} (UTC)`;
}
