import { describe, expect, it } from "vitest";

import {
    MESSAGE_PARTIAL_INTERVAL_MS,
    streamingMessagePartial,
    type StreamingAssistantMessage,
} from "../../sources/api/impl/streamingMessagePartial.js";

function streaming(text: string, announcedAt = 0): StreamingAssistantMessage {
    return {
        announcedAt,
        committed: [],
        createdAt: 0,
        current: [{ text, type: "text" }],
        messageId: "message1",
        runId: "run1",
        seq: 0,
    };
}

/** Streams `chunks`, one every `everyMs`, the way the API does, and records each partial. */
function stream(chunks: readonly string[], everyMs: number): { at: number; text: string }[] {
    const message = streaming("");
    const offsets = [0];
    const partials: { at: number; text: string }[] = [];
    chunks.forEach((chunk, index) => {
        const at = (index + 1) * everyMs;
        const block = message.current[0]!;
        message.current = [{ ...block, text: `${String(block["text"])}${chunk}` }];
        offsets[0] = offsets[0]! + chunk.length;
        const content = streamingMessagePartial(message, offsets, at);
        if (content === undefined) return;
        message.announcedAt = at;
        partials.push({ at, text: String(content[0]?.["text"]) });
    });
    return partials;
}

describe("streaming message partials", () => {
    it("sends at most one whole copy every 5 seconds while text grows", () => {
        const chunks = Array.from({ length: 24 }, (_, index) => `${String(index)} `);
        const partials = stream(chunks, 500);

        expect(partials.map(({ at }) => at)).toEqual([5_000, 10_000]);
        // Each carries everything streamed so far, through the delta it follows.
        expect(partials[0]?.text).toBe(chunks.slice(0, 10).join(""));
        expect(partials[1]?.text).toBe(chunks.slice(0, 20).join(""));
    });

    it("counts from the last whole copy, whether a creation, an update, or a partial", () => {
        expect(MESSAGE_PARTIAL_INTERVAL_MS).toBe(5_000);
        // A `message.updated` at 3 s moved the last whole copy there.
        expect(streamingMessagePartial(streaming("Hi", 3_000), [2], 7_999)).toBeUndefined();
        expect(streamingMessagePartial(streaming("Hi", 3_000), [2], 8_000)).toEqual([
            { text: "Hi", type: "text" },
        ]);
    });

    it("sends nothing while a slow stream stays within the interval", () => {
        expect(stream(["a", "b", "c"], 1_600)).toEqual([]);
    });

    it("carries earlier segments and settled tool calls with the streaming block", () => {
        const message: StreamingAssistantMessage = {
            ...streaming("After the call"),
            committed: [
                { text: "Before", type: "text" },
                { id: "call1", name: "exec_command", status: "completed", type: "tool_call" },
            ],
        };

        // A tool call is never streamed by delta, so it has no offset.
        const offsets: number[] = [];
        offsets[0] = 6;
        offsets[2] = 14;

        expect(streamingMessagePartial(message, offsets, 5_000)).toEqual([
            { text: "Before", type: "text" },
            { id: "call1", name: "exec_command", status: "completed", type: "tool_call" },
            { text: "After the call", type: "text" },
        ]);
    });

    it("withholds a copy that would contradict the deltas already sent", () => {
        // The deltas announced 5 characters, but the API holds only 2 of them.
        expect(streamingMessagePartial(streaming("Hi"), [5], 5_000)).toBeUndefined();
        // A delta landed on a block the API does not hold.
        expect(streamingMessagePartial(streaming("Hi"), [2, 3], 5_000)).toBeUndefined();
    });
});
