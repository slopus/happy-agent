import { createAgentGym, runGymSql, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, expect, it } from "vitest";

const running = new Set<AgentGym>();

afterEach(async () => {
    await Promise.all([...running].map(async (gym) => await gym.dispose()));
    running.clear();
});

/** An installation that used workflows keeps its settings file and its saved runs. */
it("starts without workflows when its settings and database still mention them", async () => {
    const gym = await createAgentGym({
        config: "[features]\nworkflows = true\n",
        inference: [
            { content: [{ type: "text", text: "Ready." }] },
            { content: [{ type: "text", text: "Still ready." }] },
        ],
    });
    running.add(gym);
    await gym.send("Are you there?");

    await gym.restart({
        whileStopped: async () => {
            await runGymSql(gym.happyHome, [
                `INSERT INTO happy_agent_module_workflow_runs
                 (agent_id, id, workflow, status, created_at, updated_at, run_json)
                 VALUES ('keepagent', 'keeprun', 'audit', 'running', 1, 1, '{"preserve":true}')`,
            ]);
        },
    });
    await gym.send("And after a restart?");

    expect((await gym.client.getConfig()).config.features.workflows).toBe(false);
    const request = gym.inference.requests.at(-1)!;
    const surface = JSON.stringify({ tools: request.tools, instructions: request.instructions });
    for (const name of [
        "run_workflow",
        "list_workflows",
        "workflow_status",
        "workflow_logs",
        "wait_workflow",
        "resume_workflow",
        "cancel_workflow",
    ])
        expect(surface).not.toContain(name);

    await gym.restart({
        whileStopped: async () => {
            await runGymSql(gym.happyHome, [
                "CREATE TABLE retirement_checks (ok INTEGER CHECK (ok = 1))",
                `INSERT INTO retirement_checks SELECT COUNT(*) FROM happy_agent_module_workflow_runs
                 WHERE id = 'keeprun' AND run_json = '{"preserve":true}'`,
            ]);
        },
    });
    expect(gym.errors).toEqual([]);
    expect(gym.inference.unscripted).toEqual([]);
}, 30_000);
