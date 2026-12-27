import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, expect, it, vi } from "vitest";

/**
 * An endpoint that reports no context window gets the 128k default, which compacts at 108.8k. The
 * prompt and tools alone once exceeded that, so every turn compacted and none of them helped. The
 * vendor here counts tokens at the density Qwen showed for this same request.
 */
const MODEL = "qwen4-max";
const KEY_VARIABLE = "GYM_QWEN_API_KEY";
const BYTES_PER_TOKEN = 2.43;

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

it("keeps short turns on a default-window model free of compaction", async () => {
    const turnTokens: number[] = [];
    let compactions = 0;
    server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            if (request.method !== "POST") {
                response.writeHead(404).end();
                return;
            }
            const raw = Buffer.concat(chunks);
            const body = JSON.parse(raw.toString("utf8")) as {
                readonly messages: readonly unknown[];
                readonly tools?: readonly unknown[];
            };
            const tokens = Math.ceil(raw.byteLength / BYTES_PER_TOKEN);
            if (body.tools !== undefined) turnTokens.push(tokens);
            else if (JSON.stringify(body.messages.at(-1)).includes("summary of the conversation"))
                compactions += 1;
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(
                [
                    { choices: [{ index: 0, delta: { role: "assistant", content: "Hello." } }] },
                    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
                    { choices: [], usage: { prompt_tokens: tokens, completion_tokens: 2 } },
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
    const { autoCompactWindow } = (await gym.client.getConfig()).config.models[MODEL]!;
    expect(autoCompactWindow).toBe(108_800);

    const qwen = { providerId: "qwen", modelId: MODEL, effort: "medium" };
    for (const text of ["test", "test again", "one more test"]) await gym.send(text, qwen);

    expect({ turns: turnTokens.length, compactions }).toEqual({ turns: 3, compactions: 0 });
    // Room for a real conversation, not only a first message, before compaction starts.
    expect(Math.max(...turnTokens)).toBeLessThan(autoCompactWindow! * 0.3);
});
