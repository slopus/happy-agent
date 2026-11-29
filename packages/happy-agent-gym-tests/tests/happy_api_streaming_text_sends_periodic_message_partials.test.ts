import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const activeGyms = new Set<AgentGym>();

afterEach(async () => {
    await Promise.all([...activeGyms].map(async (gym) => await gym.dispose()));
    activeGyms.clear();
});

interface JournalEvent {
    readonly type: string;
    readonly occurredAt: number;
    readonly payload: Record<string, unknown>;
}

function textOf(message: unknown): string {
    const content = (message as { content?: { type?: string; text?: string }[] }).content;
    return content?.[0]?.type === "text" ? (content[0].text ?? "") : "";
}

describe("public API streaming partials", () => {
    it("sends a whole copy of the streaming message at most every 5 seconds", async () => {
        // 15 chunks, one every 450 ms: the stream lasts longer than one interval.
        const answer = Array.from(
            { length: 15 },
            (_, index) => `chunk${String(index).padStart(2, "0")} `,
        ).join("");
        let agentCalls = 0;
        const gym = await createAgentGym({
            inference: (request) => {
                if (request.sessionId.startsWith("naming:")) {
                    return { content: [{ text: "<title>Partials</title>", type: "text" }] };
                }
                agentCalls += 1;
                return {
                    content: [{ text: answer, type: "text" }],
                    textDeltaChunkSize: 8,
                    textDeltaDelayMs: 450,
                };
            },
            timeoutMs: 30_000,
        });
        activeGyms.add(gym);

        const health = (await gym.client.getHealth()) as { capabilities?: Record<string, unknown> };
        expect(health.capabilities?.["messagePartials"]).toBe(true);

        const sent = await gym.send("stream a long answer");
        expect(agentCalls).toBe(1);

        const events = (await gym.sessionEvents()) as unknown as readonly JournalEvent[];
        const created = events.find(
            (event) =>
                event.type === "message.created" &&
                event.payload["runId"] === sent.runId &&
                (event.payload["message"] as { role?: string }).role === "agent",
        );
        expect(created).toBeDefined();
        const messageId = (created!.payload["message"] as { id: string }).id;
        const ofMessage = events.filter(
            (event) =>
                event.payload["messageId"] === messageId ||
                (event.payload["message"] as { id?: string } | undefined)?.id === messageId,
        );

        let streamed = "";
        let seq = 0;
        let announcedAt = created!.occurredAt;
        const partials: JournalEvent[] = [];
        for (const event of ofMessage) {
            if (event.type === "message.delta") {
                expect(event.payload["offset"]).toBe(streamed.length);
                // Every delta of the message is numbered from 1, one more each time.
                seq += 1;
                expect(event.payload["seq"]).toBe(seq);
                streamed += String(event.payload["append"]);
            } else if (event.type === "message.updated") {
                // A whole copy names the last delta it holds.
                expect(event.payload["seq"]).toBe(seq);
                announcedAt = event.occurredAt;
            } else if (event.type === "message.partial") {
                partials.push(event);
                expect(event.payload).toMatchObject({
                    agentId: gym.defaultSessionId,
                    runId: sent.runId,
                    message: { id: messageId, role: "agent" },
                    seq,
                });
                // It holds exactly what the deltas before it streamed, so deltas after it apply.
                expect(textOf(event.payload["message"])).toBe(streamed);
                expect(event.occurredAt - announcedAt).toBeGreaterThanOrEqual(5_000);
                announcedAt = event.occurredAt;
            }
        }
        expect(streamed).toBe(answer);
        expect(partials.length).toBeGreaterThanOrEqual(1);
        expect(partials.length).toBeLessThan(15);

        // The run's end supersedes every partial: none follows it.
        const finished = events.findIndex(
            (event) =>
                event.type === "run.finished" &&
                (event.payload["run"] as { id?: string }).id === sent.runId,
        );
        expect(finished).toBeGreaterThan(events.lastIndexOf(partials.at(-1)!));
        const history = await gym.history();
        expect(JSON.stringify(history.runs.at(-1)?.messages ?? [])).toContain(answer.trim());
    }, 60_000);
});
