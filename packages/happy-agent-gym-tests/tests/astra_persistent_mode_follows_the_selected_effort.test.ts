import { createAgentGym } from "@slopus/happy-agent-gym";
import { expect, it } from "vitest";

it("scopes persistent guidance to Astra's selected effort and never wakes a finished turn", async () => {
    const modelId = "openai/gpt-6.3-astra";
    const gym = await createAgentGym({
        models: [
            {
                providerId: "gym",
                id: modelId,
                name: "Astra",
                defaultEffort: "high",
                effortLevels: ["high", "persistent"],
            },
            {
                providerId: "gym",
                id: "openai/gpt-6.2-astra",
                name: "Previous Astra",
                defaultEffort: "high",
                effortLevels: ["high"],
            },
        ],
        inference: [
            { content: [{ type: "text", text: "Ready." }] },
            { content: [{ type: "tool_call", name: "get_usage", arguments: {} }] },
            { content: [{ type: "text", text: "Checked." }] },
            { content: [{ type: "text", text: "Back." }] },
        ],
    });
    try {
        const defaults = { providerId: "gym", modelId, effort: "persistent" };
        await gym.http.ok("PATCH", "/v0/config", { defaults });
        expect(
            (
                await gym.http.request("PATCH", "/v0/config", {
                    defaults: { ...defaults, modelId: "openai/gpt-6.2-astra" },
                })
            ).status,
        ).toBe(400);
        await gym.send("Ready?", { effort: "high" });
        expect(JSON.stringify(gym.inference.last?.messages)).not.toContain("Persistent mode");
        await gym.send("Check usage.", { effort: "persistent" });
        expect(gym.inference.requests).toHaveLength(3);
        expect(gym.inference.last?.effort).toBe("persistent");
        const messages = JSON.stringify(gym.inference.last?.messages);
        expect(messages.match(/Persistent mode is on/g)).toHaveLength(1);
        expect(messages.match(/Rolling working deadline/g)).toHaveLength(1);
        for (const tool of ["create_goal", "get_goal", "update_goal", "clear_goal"]) {
            expect(gym.inference.lastTools()).not.toContain(tool);
        }
        await gym.restart();
        expect((await gym.client.getAgentMode(gym.defaultSessionId)).mode?.effort).toBe(
            "persistent",
        );
        await gym.send("Back to normal.", { effort: "high" });
        expect(gym.inference.last?.effort).toBe("high");
        expect(JSON.stringify(gym.inference.last?.messages)).toContain("Persistent mode is off");
        expect(gym.inference.requests).toHaveLength(4);
        expect(gym.inference.unscripted).toEqual([]);
        expect(gym.errors).toEqual([]);
    } finally {
        await gym.dispose();
    }
});
