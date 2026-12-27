import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, expect, it, vi } from "vitest";

/**
 * Chat Completions endpoints have no native tool search, so Happy gives them `tool_search` and
 * `call_tool` as functions. The endpoint here plays the model: it searches, calls what it found,
 * and answers, while the real daemon runs the found tool.
 */
const MODEL = "qwen4-max";
const KEY_VARIABLE = "GYM_QWEN_API_KEY";

let server: Server | undefined;
let gym: AgentGym | undefined;

afterEach(async () => {
    await gym?.dispose();
    gym = undefined;
    await new Promise<void>((resolve) =>
        server === undefined ? resolve() : server.close(() => resolve()),
    );
    server = undefined;
    vi.unstubAllEnvs();
});

it("runs a deferred tool the model found by searching, without changing the cached prefix", async () => {
    const replies: object[] = [
        call("search-1", "tool_search", { query: "list projects" }),
        call("call-1", "call_tool", { name: "list_projects", arguments: {} }),
        { content: "You have one project." },
        { content: "You're welcome." },
    ];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- decoded request bodies
    const turns: any[] = [];
    server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            if (request.method !== "POST") {
                response.writeHead(404).end();
                return;
            }
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const agentTurn = body.tools?.some(
                (tool: { function: { name: string } }) => tool.function.name === "tool_search",
            );
            const delta = agentTurn ? replies[turns.length]! : { content: "Projects" };
            if (agentTurn) turns.push(body);
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(
                [
                    { choices: [{ index: 0, delta }] },
                    {
                        choices: [
                            {
                                index: 0,
                                delta: {},
                                finish_reason: "tool_calls" in delta ? "tool_calls" : "stop",
                            },
                        ],
                    },
                    { choices: [], usage: { prompt_tokens: 9_000, completion_tokens: 20 } },
                ]
                    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
                    .join("") + "data: [DONE]\n\n",
            );
        });
    });
    const listening = server;
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    vi.stubEnv(KEY_VARIABLE, "gym-qwen-key");
    gym = await createAgentGym({
        config: [
            "[providers.qwen]",
            'type = "openai_compatible"',
            'name = "Qwen Gateway"',
            "enabled = true",
            `base_url = "http://127.0.0.1:${(listening.address() as AddressInfo).port}/v1"`,
            `api_key_env = "${KEY_VARIABLE}"`,
            `models = ["${MODEL}"]`,
            "",
        ].join("\n"),
        liveProviders: ["qwen"],
        permissionMode: "auto",
    });

    const qwen = { providerId: "qwen", modelId: MODEL, effort: "medium" };
    await gym.send("Which projects do I have?", qwen);
    await gym.send("Thanks.", qwen);

    expect(turns).toHaveLength(4);
    const names = turns[0].tools.map((tool: { function: { name: string } }) => tool.function.name);
    expect(names).toEqual(expect.arrayContaining(["Bash", "tool_search", "call_tool"]));
    expect(names).not.toContain("list_projects");
    for (const [index, turn] of turns.slice(1).entries()) {
        const before = turns[index];
        expect(turn.tools).toEqual(before.tools);
        expect(turn.messages.slice(0, before.messages.length)).toEqual(before.messages);
    }
    const found = turns[1].messages.at(-1);
    expect(found).toMatchObject({ role: "tool", tool_call_id: "search-1" });
    expect(found.content).toContain('"name":"list_projects"');
    const listed = turns[2].messages.at(-1);
    expect(listed).toMatchObject({ role: "tool", tool_call_id: "call-1" });
    expect(listed.content).toContain("workspace");

    // People see the tool that ran, not the machinery that found it.
    const history = JSON.stringify(await gym.history());
    expect(history).toContain('"name":"list_projects"');
    expect(history).not.toContain("tool_search");
    expect(history).not.toContain("call_tool");
});

function call(id: string, name: string, args: object): object {
    return {
        tool_calls: [
            { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
        ],
    };
}
