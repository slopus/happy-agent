import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    createAgentGym,
    type AgentGym,
    type GymInferenceRequest,
    type GymTurn,
} from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running = new Set<AgentGym>();
afterEach(async () => {
    await Promise.all([...running].map((gym) => gym.dispose()));
    running.clear();
}, 30_000);

const server = fileURLToPath(new URL("./fixtures/recordsMcpServer.mjs", import.meta.url));
const CREATE_RECORDS = "mcp__records__create_records";

/** A gym whose user-wide mcp.toml holds the records server, and whose agent runs what it is told. */
async function harness() {
    let command: GymTurn | undefined;
    let latest: GymInferenceRequest | undefined;
    const gym = await createAgentGym({
        timeoutMs: 30_000,
        inference: (request) => {
            if (request.sessionId.startsWith("naming:")) {
                return { content: [{ type: "text", text: "Records check" }] };
            }
            latest = request;
            const next = command;
            command = undefined;
            return next ?? { content: [{ type: "text", text: "Settled." }] };
        },
    });
    running.add(gym);
    await writeFile(
        join(gym.publicHomePath, process.platform === "darwin" ? "Config" : "config", "mcp.toml"),
        `[mcp_servers.records]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([server])}\n`,
        "utf8",
    );
    await gym.restart();
    let callIndex = 0;
    async function run(name: string, args: Record<string, unknown>) {
        const callId = `records_${String(++callIndex)}`;
        command = { content: [{ type: "tool_call", name, arguments: args, callId }] };
        await gym.send(`Please run ${name}.`, { permissionMode: "full_access" });
        return (
            await gym.waitUntil(
                () => gym.inference.toolResults().find((item) => item.callId === callId),
                `${name} to finish`,
            )
        ).text;
    }
    return { gym, run, offered: () => latest?.tools.map((tool) => tool.name) ?? [] };
}

describe("an MCP tool with a deeply nested input schema", () => {
    it("is listed, offered as a direct tool, and callable like the server's other tools", async () => {
        const { gym, run, offered } = await harness();
        // Servers start in the background, so the first question waits until this one is connected.
        await gym.waitUntil(
            async () =>
                (await run("list_mcp_servers", {})).includes("records\tconnected")
                    ? true
                    : undefined,
            "the records server to connect",
        );

        const listed: string[] = [];
        let cursor: string | undefined;
        do {
            const page = await run("list_mcp_tools", {
                server: "records",
                ...(cursor === undefined ? {} : { cursor }),
            });
            for (const [, name] of page.matchAll(/^(\S+) — /gmu)) listed.push(name!);
            cursor = /More results at cursor (\d+)\./u.exec(page)?.[1];
        } while (cursor !== undefined);
        expect(listed).toContain("create_records");
        expect(listed).toHaveLength(63);

        expect(offered()).toContain(CREATE_RECORDS);
        expect(offered().filter((name) => name.startsWith("mcp__records__"))).toHaveLength(63);
        await expect(run(CREATE_RECORDS, { records: [] })).resolves.toBe("ran create_records");
        expect(gym.errors).toEqual([]);
    }, 120_000);
});
