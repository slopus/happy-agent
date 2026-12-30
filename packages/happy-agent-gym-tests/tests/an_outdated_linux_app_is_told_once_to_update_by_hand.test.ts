import { afterEach, describe, expect, it } from "vitest";

import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";

const running = new Set<AgentGym>();

afterEach(async () => {
    await Promise.all([...running].map(async (gym) => await gym.dispose()));
    running.clear();
});

const NAME = "Notice from Happy Team";

function userAgent(version: string, system: string): string {
    return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Happy/${version} Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36`;
}

const OUTDATED = userAgent("2026.12.7", "X11; Linux x86_64");

async function open(gym: AgentGym, agent: string, token = gym.token): Promise<number> {
    const response = await fetch(`${gym.httpUrl}/v0/tasks`, {
        headers: { authorization: `Bearer ${token}`, "user-agent": agent },
    });
    await response.text();
    return response.status;
}

async function notices(gym: AgentGym) {
    const { tasks } = await gym.client.listTasks();
    return tasks.filter((task) => task.name === NAME);
}

/** A task made after the requests under test, so anything they started has had its turn. */
async function settle(gym: AgentGym, name: string): Promise<void> {
    await gym.http.ok("POST", "/v0/tasks", { name });
}

describe.runIf(process.platform === "linux")("an outdated Linux app", () => {
    it("finds one task that says to update by hand, without a model", async () => {
        const gym = await createAgentGym({ inference: [] });
        running.add(gym);
        await Promise.all([open(gym, OUTDATED), open(gym, OUTDATED), open(gym, OUTDATED)]);

        const [notice] = await gym.waitUntil(async () => {
            const found = await notices(gym);
            return found.length > 0 ? found : undefined;
        }, "the update notice");
        const history = JSON.stringify(
            await gym.http.ok("GET", `/v0/agents/${notice!.agent.id}/messages`),
        );
        expect(history).toContain("you'll need to download the latest version manually");
        expect(history).toContain("https://link.happy.engineering/download");
        expect(history).toContain('"kind":"standalone"');

        await gym.restart();
        await open(gym, OUTDATED);
        await settle(gym, "After the restart");
        expect(await notices(gym)).toHaveLength(1);

        // Archived, it stays gone.
        await gym.client.archiveTask(notice!.id, { ifMatch: notice!.version });
        await gym.restart();
        await open(gym, OUTDATED);
        await settle(gym, "After archiving");
        expect((await notices(gym)).filter((task) => task.status === "active")).toEqual([]);

        expect(gym.inference.requests).toEqual([]);
        expect(gym.inference.unscripted).toEqual([]);
        expect(gym.errors).toEqual([]);
    });

    it("is the only one told", async () => {
        const gym = await createAgentGym({ inference: [] });
        running.add(gym);
        expect(await open(gym, userAgent("2026.12.8", "X11; Linux x86_64"))).toBe(200);
        expect(await open(gym, userAgent("2026.12.7", "Macintosh; Intel Mac OS X 10_15_7"))).toBe(
            200,
        );
        expect(await open(gym, userAgent("2026.12.7", "Windows NT 10.0; Win64; x64"))).toBe(200);
        expect(await open(gym, "curl/8.14.1")).toBe(200);
        expect(await open(gym, OUTDATED, "x".repeat(43))).toBe(401);
        await settle(gym, "After every other app");
        expect(await notices(gym)).toEqual([]);
        expect(gym.inference.requests).toEqual([]);
    });
});
