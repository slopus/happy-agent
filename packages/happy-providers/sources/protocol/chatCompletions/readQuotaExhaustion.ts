import { APIError } from "openai";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { extractProviderRetryResetAt } from "@/core/extractProviderErrorDiagnostics.js";

const errorBodySchema = Type.Object({ message: Type.String({ minLength: 1, maxLength: 2_048 }) });

/** "Your token-plan 1-month quota has been exhausted." */
const EXHAUSTED = /\bquota (?:has been|is) (?:exhausted|used up)\b/iu;
/** "The quota will reset at 01-19 16:00:00 UTC.", with or without a year. */
const RESET_AT =
    /\bresets? at (?:(\d{4})-)?(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))? ?(?:UTC|Z)\b/iu;
const DAY_MS = 24 * 60 * 60 * 1_000;

export interface QuotaExhaustion {
    /** The vendor's own sentence, without the SDK's status prefix. */
    readonly message: string;
    /** Absolute reset time in epoch milliseconds. */
    readonly resetAt?: number;
}

/**
 * Tells a spent plan from a momentary throttle when both arrive as HTTP 429.
 *
 * The sentence decides, not the error code. Alibaba Cloud answers `insufficient_quota` both for a
 * spent plan ("quota has been exhausted") and for a tokens-per-minute limit that clears by itself
 * ("You exceeded your current quota"), so failing on the code would end turns a retry completes.
 */
export function readQuotaExhaustion(
    error: unknown,
    now: number = Date.now(),
): QuotaExhaustion | undefined {
    // An error reported inside an open stream carries no status.
    if (!(error instanceof APIError) || (error.status !== undefined && error.status !== 429))
        return undefined;
    const message = Value.Check(errorBodySchema, error.error) ? error.error.message.trim() : "";
    if (!EXHAUSTED.test(message)) return undefined;
    const resetAt = readResetTime(message, now) ?? extractProviderRetryResetAt(error, () => now);
    return { message, ...(resetAt === undefined ? {} : { resetAt }) };
}

function readResetTime(message: string, now: number): number | undefined {
    const match = RESET_AT.exec(message);
    if (match === null) return undefined;
    const [month, day, hour, minute, second] = match.slice(2).map((part) => Number(part ?? 0)) as [
        number,
        number,
        number,
        number,
        number,
    ];
    const at = (year: number): number | undefined => {
        const time = Date.UTC(year, month - 1, day, hour, minute, second);
        const date = new Date(time);
        // Date.UTC rolls an impossible date over instead of refusing it.
        return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? time : undefined;
    };
    if (match[1] !== undefined) return at(Number(match[1]));
    // Without a year, the reset is the next such date; a day of slack covers a skewed clock.
    const year = new Date(now).getUTCFullYear();
    const thisYear = at(year);
    return thisYear !== undefined && thisYear >= now - DAY_MS ? thisYear : at(year + 1);
}
