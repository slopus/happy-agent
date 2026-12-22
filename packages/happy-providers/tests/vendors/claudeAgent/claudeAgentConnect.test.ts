import { mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as acp from "@agentclientprotocol/sdk";
import { Type } from "@sinclair/typebox";
import { afterEach, expect, it, vi } from "vitest";

import {
    ACP_APPROVED_TOOLS_META,
    ACP_BRIDGED_CALL_META,
    type AcpConnection,
} from "@/protocol/acp/AcpConnection.js";
import { AcpToolBridgeServer } from "@/protocol/acp/impl/AcpToolBridgeServer.js";
import { claudeAgentConnect } from "@/vendors/claudeAgent/claudeAgentConnect.js";

const SUMMARY = "SUMMARY OF EVERYTHING SO FAR";

const servers: Server[] = [];
const connections: AcpConnection[] = [];
afterEach(() => {
    vi.unstubAllEnvs();
    for (const connection of connections.splice(0)) connection.terminate();
    for (const server of servers.splice(0)) server.close();
});

/**
 * Anthropic's Messages API as far as Claude Code needs it. Every prompt is `cached()` tokens of
 * cache plus 10 uncached ones until Claude Code compacts it to 5k; past 200k it is refused as the
 * real API refuses it.
 */
async function fakeMessagesApi(cached: () => number) {
    let summaries = 0;
    const requests: { body: string; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
            if (request.method !== "POST" || request.url?.split("?")[0] !== "/v1/messages") {
                response.writeHead(404).end();
                return;
            }
            requests.push({ body, headers: request.headers });
            // Claude Code validates an explicit model ID with a non-streaming request first.
            const input = JSON.parse(body);
            if (!input.stream) {
                response.writeHead(200, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        id: "msg_validation",
                        type: "message",
                        role: "assistant",
                        model: input.model,
                        content: [{ type: "text", text: "ok" }],
                        stop_reason: "end_turn",
                        usage: { input_tokens: 1, output_tokens: 1 },
                    }),
                );
                return;
            }
            const summarizing = body.includes("Your task is to create a detailed summary");
            const prompt = summarizing || body.includes(SUMMARY) ? 5_000 : cached();
            if (prompt > 200_000) {
                response.writeHead(400, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        type: "error",
                        error: { type: "invalid_request_error", message: "prompt is too long" },
                    }),
                );
                return;
            }
            if (summarizing) summaries++;
            const text = summarizing ? `<summary>${SUMMARY}</summary>` : "ok";
            const events = [
                {
                    type: "message_start",
                    message: {
                        id: `msg_${Math.random()}`,
                        type: "message",
                        role: "assistant",
                        model: "claude-sonnet-4-5",
                        content: [],
                        stop_reason: null,
                        usage: {
                            input_tokens: 10,
                            cache_read_input_tokens: prompt,
                            cache_creation_input_tokens: 0,
                            output_tokens: 1,
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                },
                { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
                { type: "content_block_stop", index: 0 },
                {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn" },
                    usage: { output_tokens: 7 },
                },
                { type: "message_stop" },
            ];
            response.writeHead(200, { "content-type": "text/event-stream" });
            for (const event of events) {
                response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            }
            response.end();
        });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        requests: () => requests,
        summaries: () => summaries,
    };
}

it("selects both explicit 5.6 models in Claude Code even with an alias-only SDK menu", async () => {
    const api = await fakeMessagesApi(() => 1_000);
    const directory = mkdtempSync(join(tmpdir(), "claude-agent-models-"));
    const connection = await claudeAgentConnect({
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: "sk-ant-test",
        CLAUDE_CONFIG_DIR: join(directory, "config"),
    })(directory, {
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        sessionUpdate: async () => {},
    } as acp.Client);
    connections.push(connection);
    const { sessionId, configOptions } = await connection.conn.newSession({
        cwd: directory,
        mcpServers: [],
    });
    for (const value of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
        expect(configOptions?.find((option) => option.id === "model")).toMatchObject({
            options: expect.arrayContaining([expect.objectContaining({ value })]),
        });
        await connection.conn.setSessionConfigOption({ sessionId, configId: "model", value });
        await connection.conn.prompt({
            sessionId,
            prompt: [{ type: "text", text: `hello ${value}` }],
        });
        expect(JSON.parse(api.requests().at(-1)!.body)).toMatchObject({
            model: value,
            stream: true,
        });
    }
}, 15_000);

it("identifies Happy on Claude Code harness requests over inherited host env", async () => {
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
    vi.stubEnv("CLAUDE_AGENT_SDK_CLIENT_APP", "other-client/1.0");
    const api = await fakeMessagesApi(() => 1_000);
    const directory = mkdtempSync(join(tmpdir(), "claude-agent-connect-id-"));
    const connection = await claudeAgentConnect({
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: "sk-ant-test",
        CLAUDE_CONFIG_DIR: join(directory, "config"),
    })(directory, {
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        sessionUpdate: async () => {},
    } as acp.Client);
    connections.push(connection);
    const { sessionId } = await connection.conn.newSession({ cwd: directory, mcpServers: [] });
    await connection.conn.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });

    const request = api.requests()[0];
    expect(request?.headers["user-agent"]).toMatch(
        /^claude-cli\/\S+ \(external, happy, .*client-app\/happy\)$/u,
    );
    expect(request?.headers["x-client-app"]).toBe("happy");
    expect(request?.body).toContain("cc_entrypoint=happy;");

    const versionedConnection = await claudeAgentConnect({
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: "sk-ant-test",
        CLAUDE_AGENT_SDK_CLIENT_APP: "happy/2026.12.2",
        CLAUDE_CONFIG_DIR: join(directory, "config-versioned"),
    })(directory, {
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        sessionUpdate: async () => {},
    } as acp.Client);
    connections.push(versionedConnection);
    const versionedSession = await versionedConnection.conn.newSession({
        cwd: directory,
        mcpServers: [],
    });
    await versionedConnection.conn.prompt({
        sessionId: versionedSession.sessionId,
        prompt: [{ type: "text", text: "hello again" }],
    });

    const versionedRequest = api.requests()[1];
    expect(versionedRequest?.headers["user-agent"]).toMatch(
        /^claude-cli\/\S+ \(external, happy, .*client-app\/happy\/2026\.12\.2\)$/u,
    );
    expect(versionedRequest?.headers["x-client-app"]).toBe("happy/2026.12.2");
    expect(versionedRequest?.body).toContain("cc_entrypoint=happy;");
}, 120_000);

it("lets Claude Code compact its own context and reports the context it fills", async () => {
    let cached = 30_000;
    const api = await fakeMessagesApi(() => cached);
    const directory = mkdtempSync(join(tmpdir(), "claude-agent-connect-"));
    const connection = await claudeAgentConnect({
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: "sk-ant-test",
        CLAUDE_CONFIG_DIR: join(directory, "config"),
    })(directory, {
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        sessionUpdate: async () => {},
    } as acp.Client);
    connections.push(connection);
    const { sessionId } = await connection.conn.newSession({ cwd: directory, mcpServers: [] });
    const turn = async (text: string) =>
        (await connection.conn.prompt({ sessionId, prompt: [{ type: "text", text }] })).usage;

    expect((await turn("first"))?.inputTokens).toBe(30_010);
    cached = 230_000;
    expect((await turn("second"))?.inputTokens).toBe(5_010);
    expect(api.summaries()).toBe(1);
}, 120_000);

/** The Messages API, calling `list_projects` and then `delete_artifact` before it answers. */
async function toolCallingMessagesApi() {
    const server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
            if (request.method !== "POST" || request.url?.split("?")[0] !== "/v1/messages") {
                response.writeHead(404).end();
                return;
            }
            const loop = body.includes("mcp__happy__delete_artifact");
            const next = !loop
                ? undefined
                : !body.includes('"tool_use_id":"tu_list"')
                  ? { id: "tu_list", name: "mcp__happy__list_projects" }
                  : !body.includes('"tool_use_id":"tu_delete"')
                    ? { id: "tu_delete", name: "mcp__happy__delete_artifact" }
                    : undefined;
            const block =
                next === undefined
                    ? [
                          {
                              type: "content_block_start",
                              index: 0,
                              content_block: { type: "text", text: "" },
                          },
                          {
                              type: "content_block_delta",
                              index: 0,
                              delta: { type: "text_delta", text: "done" },
                          },
                      ]
                    : [
                          {
                              type: "content_block_start",
                              index: 0,
                              content_block: {
                                  type: "tool_use",
                                  id: next.id,
                                  name: next.name,
                                  input: {},
                              },
                          },
                          {
                              type: "content_block_delta",
                              index: 0,
                              delta: { type: "input_json_delta", partial_json: "{}" },
                          },
                      ];
            const events = [
                {
                    type: "message_start",
                    message: {
                        id: `msg_${Math.random()}`,
                        type: "message",
                        role: "assistant",
                        model: "claude-sonnet-4-5",
                        content: [],
                        stop_reason: null,
                        usage: { input_tokens: 10, output_tokens: 1 },
                    },
                },
                ...block,
                { type: "content_block_stop", index: 0 },
                {
                    type: "message_delta",
                    delta: { stop_reason: next === undefined ? "end_turn" : "tool_use" },
                    usage: { output_tokens: 7 },
                },
                { type: "message_stop" },
            ];
            response.writeHead(200, { "content-type": "text/event-stream" });
            for (const event of events) {
                response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            }
            response.end();
        });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it("runs Happy's approved tools without asking and marks an ask about another as Happy's", async () => {
    const url = await toolCallingMessagesApi();
    const ran: string[] = [];
    const parameters = Type.Object({});
    const bridge = await AcpToolBridgeServer.start(
        [
            { name: "list_projects", parameters, autoReview: "never" },
            { name: "delete_artifact", parameters },
        ],
        (call) => {
            ran.push(call.tool.name);
            call.resolve({ content: [{ type: "text", text: "ok" }] });
        },
    );
    try {
        const directory = mkdtempSync(join(tmpdir(), "claude-agent-connect-"));
        const asks: acp.RequestPermissionRequest[] = [];
        const connection = await claudeAgentConnect({
            ANTHROPIC_BASE_URL: url,
            ANTHROPIC_API_KEY: "sk-ant-test",
            CLAUDE_CONFIG_DIR: join(directory, "config"),
        })(directory, {
            requestPermission: async (params) => {
                asks.push(params);
                return { outcome: { outcome: "selected", optionId: "allow" } };
            },
            sessionUpdate: async () => {},
        } as acp.Client);
        connections.push(connection);
        const { sessionId } = await connection.conn.newSession({
            cwd: directory,
            mcpServers: [
                {
                    type: "http",
                    name: "happy",
                    url: bridge.url,
                    headers: Object.entries(bridge.headers).map(([name, value]) => ({
                        name,
                        value,
                    })),
                },
            ],
            _meta: { [ACP_APPROVED_TOOLS_META]: ["list_projects"] },
        });
        await connection.conn.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });

        expect(ran).toEqual(["list_projects", "delete_artifact"]);
        expect(asks).toHaveLength(1);
        expect(asks[0]!.toolCall._meta).toEqual({
            [ACP_BRIDGED_CALL_META]: { name: "delete_artifact", arguments: {} },
        });
    } finally {
        bridge.close();
    }
}, 120_000);
