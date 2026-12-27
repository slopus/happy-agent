import { readFile } from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenAICompatibleProvider, type SessionContext, type SessionEvent } from "@/index.js";
import { testContext } from "./testContext.js";

interface RecordedFailure {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
}

const context: SessionContext = {
    instructions: "",
    messages: [{ role: "user", content: [{ type: "text", text: "Hello." }] }],
};

afterEach(() => vi.useRealTimers());

describe("a spent plan on an OpenAI-compatible endpoint", () => {
    it("ends at once with the vendor's own sentence and its reset time", async () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 25, 12), toFake: ["Date"] });
        const { events, requests } = await replay("dashscope-token-plan-exhausted-429.json");

        expect(requests).toBe(1);
        expect(events.filter((event) => event.type === "retrying")).toEqual([]);
        expect(events.at(-1)).toMatchObject({
            type: "done",
            state: "error",
            kind: "billing_error",
            message:
                "Your token-plan 1-month quota has been exhausted. The quota will reset at 01-19 16:00:00 UTC.",
            providerError: {
                type: "out_of_tokens",
                // The vendor names no year; the reset is the next 19 January.
                resetAt: Date.UTC(2027, 0, 19, 16),
                diagnostics: { attempts: 1, code: "insufficient_quota", status: 429 },
            },
        });
    });

    it("keeps retrying a momentary token limit that shares the spent plan's code", async () => {
        const { events, requests } = await replay("dashscope-token-throughput-429.json");

        expect(requests).toBe(3);
        expect(events.at(-1)).toMatchObject({
            state: "error",
            message: "The Alibaba Cloud (Qwen) rate limit was reached.",
            providerError: { type: "rate_limit" },
        });
    });

    it("reports a spent plan without a reset time when the vendor names none", async () => {
        const { events, requests } = await replay("dashscope-token-plan-exhausted-429.json", {
            error: {
                message: "Your token-plan quota has been exhausted.",
                code: "insufficient_quota",
            },
        });

        expect(requests).toBe(1);
        const done = events.at(-1);
        expect(done).toMatchObject({ providerError: { type: "out_of_tokens" } });
        expect(done).not.toHaveProperty("providerError.resetAt");
    });
});

/** Answers every request with one recorded failure, through the provider's real transport. */
async function replay(
    name: string,
    body?: unknown,
): Promise<{ events: SessionEvent[]; requests: number }> {
    const recorded = JSON.parse(
        await readFile(new URL(`./vendors/fixtures/${name}`, import.meta.url), "utf8"),
    ) as RecordedFailure;
    let requests = 0;
    const session = await new OpenAICompatibleProvider({
        apiKey: "test-key",
        endpoint: "https://dashscope.example/compatible-mode/v1",
        vendor: "Alibaba Cloud (Qwen)",
        models: [{ id: "qwen4-max" }],
        inferenceMaxRetries: 2,
        waitForInferenceRetry: async () => {},
        fetch: async () => {
            requests += 1;
            return new Response(JSON.stringify(body ?? recorded.body), {
                status: recorded.status,
                headers: recorded.headers,
            });
        },
    }).session("quota", { instructions: "" });
    try {
        const events: SessionEvent[] = [];
        for await (const event of session.run(testContext, { context })) events.push(event);
        return { events, requests };
    } finally {
        session.destroy();
    }
}
