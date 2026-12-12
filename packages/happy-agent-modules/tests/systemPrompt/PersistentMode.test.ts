import type { AgentModuleScope } from "@slopus/happy-agent-base";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { expect, it, vi } from "vitest";

import { persistentModeNotifications } from "../../sources/systemPrompt/impl/persistentMode.js";

function store() {
    const values = new Map<string, unknown>();
    return {
        read: async (_ctx: Context, key: string) => values.get(key),
        write: async (_ctx: Context, key: string, value: unknown) => {
            values.set(key, value);
        },
        delete: async (_ctx: Context, key: string) => {
            values.delete(key);
        },
        clear: () => values.clear(),
    };
}

it("refreshes the deadline after twelve hours and keeps the clock through compaction", async () => {
    const ctx = createRootContext();
    const runKV = store();
    const historyKV = store();
    const agent = { model: "openai/gpt-6.3-astra", effort: "persistent" };
    const scope = { agent, runKV, historyKV } as unknown as AgentModuleScope;
    const notice = async () => {
        const block = (
            await persistentModeNotifications(ctx, scope, {
                type: "inference",
                inference: {
                    loopId: "loop",
                    turnId: "turn",
                    inferenceId: "request",
                    contextTokens: undefined,
                },
            })
        )?.[0]?.content[0];
        return block?.type === "text" ? block.text : undefined;
    };
    const start = Date.parse("2026-01-01T00:00:00Z");
    const hour = 3600000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
        expect(await notice()).toContain("2026-01-02T00:00:00.000Z");
        expect(await notice()).toBeUndefined();
        clock.mockReturnValue(start + hour);
        const check = await notice();
        expect(check).toContain("2026-01-02T00:00:00.000Z");
        expect(check).not.toContain("Persistent mode is on");
        historyKV.clear();
        const compacted = await notice();
        expect(compacted).toContain("Persistent mode is on");
        expect(compacted).toContain("2026-01-02T00:00:00.000Z");
        clock.mockReturnValue(start + 12 * hour);
        expect(await notice()).toContain("2026-01-02T12:00:00.000Z");
        runKV.clear();
        clock.mockReturnValue(start + 13 * hour);
        expect(await notice()).toContain("2026-01-02T13:00:00.000Z");
        agent.effort = "high";
        expect(await notice()).toContain("Persistent mode is off");
        expect(await notice()).toBeUndefined();
    } finally {
        clock.mockRestore();
    }
});
