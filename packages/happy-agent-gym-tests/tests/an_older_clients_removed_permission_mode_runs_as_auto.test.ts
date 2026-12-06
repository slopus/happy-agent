import { createAgentGym, type AgentGym, type GymInferenceRequest } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running = new Set<AgentGym>();
afterEach(async () => {
    await Promise.all([...running].map(async (gym) => await gym.dispose()));
    running.clear();
});

/**
 * Read only and Workspace write were removed. A client released before that may still send
 * either; the daemon accepts the message, runs it as Auto, and never returns the removed value.
 */
describe("a removed permission mode from an older client", () => {
    it.each(["read_only", "workspace_write"] as const)(
        "runs %s as Auto and reports Auto everywhere it is read back",
        async (permissionMode) => {
            const turns: GymInferenceRequest[] = [];
            const gym = await createAgentGym({
                inference(request) {
                    if (request.sessionId.startsWith("naming:")) {
                        return { content: [{ type: "text", text: "<title>Unused</title>" }] };
                    }
                    turns.push(request);
                    return { content: [{ type: "text", text: "Done." }] };
                },
            });
            running.add(gym);

            const accepted = await gym.send("Look around.", { permissionMode });

            expect(turns).toHaveLength(1);
            expect(turns[0]!.instructions).toContain("You are working in Auto mode.");
            const history = await gym.client.getMessages(gym.defaultSessionId);
            const user = history.runs[0]?.messages.find((message) => message.role === "user");
            expect(user).toMatchObject({ id: accepted.id, mode: { permissionMode: "auto" } });
            expect((await gym.client.getAgentMode(gym.defaultSessionId)).mode).toMatchObject({
                permissionMode: "auto",
            });
            const events = JSON.stringify(await gym.events());
            expect(events).not.toContain(`"${permissionMode}"`);

            await gym.restart();
            expect((await gym.client.getAgentMode(gym.defaultSessionId)).mode).toMatchObject({
                permissionMode: "auto",
            });
            expect(gym.errors).toEqual([]);
        },
        60_000,
    );
});
