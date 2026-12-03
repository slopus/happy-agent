import { createAgentGym, type AgentGym, type GymInferenceRequest } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running = new Set<AgentGym>();
afterEach(async () => {
    await Promise.all([...running].map((gym) => gym.dispose()));
    running.clear();
});

const FIRED = /⏰ Timer ([a-z0-9]+) fired at [A-Z][a-z]+day \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC/;

const said = (request: GymInferenceRequest): string => JSON.stringify(request.messages);

describe("a timer an agent sets for itself", () => {
    it("wakes the agent once it has gone idle", async () => {
        const gym = await createAgentGym({
            inference: (request) => {
                if (request.sessionId.startsWith("naming:"))
                    return { content: [{ type: "text", text: "<title>Timer</title>" }] };
                if (FIRED.test(said(request)))
                    return { content: [{ type: "text", text: "Woken by the timer." }] };
                if (said(request).includes("settimer"))
                    return { content: [{ type: "text", text: "The timer is set." }] };
                return {
                    content: [
                        {
                            type: "tool_call",
                            name: "set_timer",
                            callId: "settimer",
                            arguments: { in: "1s" },
                        },
                    ],
                };
            },
        });
        running.add(gym);
        await gym.send("Set a timer for one second.");

        const woken = await gym.waitUntil(
            async () => gym.inference.requests.find((request) => FIRED.test(said(request))),
            "the request the timer's notice started",
        );
        // The notice names the timer set_timer reported, alongside when it was due.
        const timerId = FIRED.exec(said(woken))?.[1];
        expect(said(woken)).toContain(`\\"timerId\\":\\"${String(timerId)}\\"`);
        expect(said(woken)).toContain(`\\"nextIn\\":\\"1s\\"`);
        expect(gym.errors).toEqual([]);
    }, 60_000);

    it("ends a wait the agent is holding when it fires", async () => {
        const gym = await createAgentGym({
            inference: (request) => {
                if (request.sessionId.startsWith("naming:"))
                    return { content: [{ type: "text", text: "<title>Timer</title>" }] };
                const text = said(request);
                if (text.includes("longwait"))
                    return { content: [{ type: "text", text: "Done waiting." }] };
                if (text.includes("settimer"))
                    return {
                        content: [
                            {
                                type: "tool_call",
                                name: "wait",
                                callId: "longwait",
                                arguments: { duration: { minutes: 10 } },
                            },
                        ],
                    };
                return {
                    content: [
                        {
                            type: "tool_call",
                            name: "set_timer",
                            callId: "settimer",
                            arguments: { in: { seconds: 1 } },
                        },
                    ],
                };
            },
        });
        running.add(gym);
        const started = Date.now();
        await gym.send("Set a timer, then wait.");

        const answered = gym.inference.requests.find((request) =>
            said(request).includes("The wait ended early"),
        );
        expect(answered).toBeDefined();
        expect(FIRED.test(said(answered!))).toBe(true);
        expect(Date.now() - started).toBeLessThan(60_000);
        expect(gym.errors).toEqual([]);
    }, 60_000);
});
