import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { ComputeModule } from "../../sources/compute/index.js";
import { ConfigModule } from "../../sources/config/index.js";
import { McpModule } from "../../sources/mcp/index.js";
import { PresenceModule } from "../../sources/presence/index.js";
import { RunnersModule } from "../../sources/runners/index.js";
import { SecretsModule } from "../../sources/secrets/index.js";
import { UserInputModule } from "../../sources/userInput/index.js";
import { resolveModuleHooks } from "../support/moduleHooks.js";

const ctx = createRootContext().named("mcp-session-expiry-test");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("an HTTP MCP server that ends its session", () => {
    it("gets a new session, and the refused tool call is sent once more on it", async () => {
        const fixture = await startSessionMcpServer();
        const module = await connectedModule(fixture.url);
        await expect(call(module)).resolves.toMatchObject({ content: [{ text: "run 1" }] });

        fixture.forgetSessions();
        await expect(call(module)).resolves.toMatchObject({ content: [{ text: "run 2" }] });

        // The refused call never ran, so the tool ran once for each call.
        expect(fixture.runs()).toBe(2);
        const calls = fixture.posts().filter((post) => post.method === "tools/call");
        expect(calls.map((call) => call.status)).toEqual([200, 404, 200]);
        expect(calls[2]?.session).not.toBe(calls[1]?.session);
        // The new session began with an initialize that named no session.
        const initializes = fixture.posts().filter((post) => post.method === "initialize");
        expect(initializes).toHaveLength(2);
        expect(initializes[1]?.session).toBeUndefined();

        await expect(call(module)).resolves.toMatchObject({ content: [{ text: "run 3" }] });
        expect(fixture.posts().filter((post) => post.method === "initialize")).toHaveLength(2);
    });

    it("never sends a tool call again after any other failure", async () => {
        const fixture = await startSessionMcpServer();
        const module = await connectedModule(fixture.url);

        fixture.failNextCall(500);
        await expect(call(module)).rejects.toThrow("HTTP 500");
        fixture.failNextCall(400);
        await expect(call(module)).rejects.toThrow("HTTP 400");

        expect(fixture.posts().filter((post) => post.method === "tools/call")).toHaveLength(2);
        expect(fixture.posts().filter((post) => post.method === "initialize")).toHaveLength(1);
        await expect(call(module)).resolves.toMatchObject({ content: [{ text: "run 1" }] });
    });

    it("fails the call, without sending it again, when no new session can start", async () => {
        const fixture = await startSessionMcpServer();
        const module = await connectedModule(fixture.url);

        fixture.forgetSessions();
        fixture.refuseInitialize();
        await expect(call(module)).rejects.toThrow(
            'MCP server "counter" ended its session and could not start a new one',
        );

        expect(fixture.posts().filter((post) => post.method === "tools/call")).toHaveLength(1);
        expect(fixture.runs()).toBe(0);
        await expect(module.listServerPage(ctx, "agent-a")).resolves.toMatchObject({
            servers: [{ name: "counter", status: "failed" }],
        });
    });
});

function call(module: McpModule) {
    return module.callTool(ctx, "agent-a", { server: "counter", name: "count" });
}

async function connectedModule(url: string): Promise<McpModule> {
    const root = await mkdtemp(join(tmpdir(), "happy-mcp-session-expiry-"));
    cleanups.push(async () => await rm(root, { force: true, recursive: true }));
    const path = join(
        root,
        process.platform === "darwin" ? "Happy/Config" : "happy/config",
        "mcp.toml",
    );
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `[mcp_servers.counter]\nurl = "${url}"\n`, "utf8");
    const config = await ConfigModule.load(join(root, ".happy"));
    const runners = new RunnersModule(config);
    const module = new McpModule(
        config,
        new UserInputModule(new PresenceModule(config)),
        { onEvent: () => () => undefined } as never,
        runners,
        new ComputeModule(config, new SecretsModule(), runners),
    );
    cleanups.push(async () => await module.close());
    await resolveModuleHooks(ctx, module);
    await expect
        .poll(async () => (await module.listServerPage(ctx, "agent-a")).servers)
        .toMatchObject([{ name: "counter", status: "connected", toolCount: 1 }]);
    return module;
}

interface SessionFixturePost {
    readonly method: string | undefined;
    readonly session: string | undefined;
    readonly status: number;
}

/**
 * A stateful Streamable HTTP MCP server on 127.0.0.1 with one `count` tool. Like the
 * specification asks, it answers 404 to a request naming a session it does not know.
 */
async function startSessionMcpServer() {
    const sessions = new Map<string, StreamableHTTPServerTransport>();
    const posts: SessionFixturePost[] = [];
    let runs = 0;
    let failure: number | undefined;
    let refuseInitialize = false;

    const http = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            void (async () => {
                // No standalone stream, so every exchange is one of the POSTs recorded here.
                if (request.method !== "POST") {
                    response.writeHead(405).end();
                    return;
                }
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                    method?: string;
                };
                const header = request.headers["mcp-session-id"];
                const session = typeof header === "string" ? header : undefined;
                const answer = (status: number) => {
                    posts.push({ method: body.method, session, status });
                    response.writeHead(status, { "content-type": "application/json" });
                    response.end(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            error: { code: -32_000, message: `HTTP ${String(status)}` },
                            id: null,
                        }),
                    );
                };
                if (body.method === "tools/call" && failure !== undefined) {
                    answer(failure);
                    failure = undefined;
                    return;
                }
                let transport = session === undefined ? undefined : sessions.get(session);
                if (transport === undefined && session !== undefined) {
                    answer(404);
                    return;
                }
                if (transport === undefined) {
                    if (refuseInitialize) {
                        answer(503);
                        return;
                    }
                    const created = new StreamableHTTPServerTransport({
                        sessionIdGenerator: () => randomUUID(),
                        enableJsonResponse: true,
                        onsessioninitialized: (id) => {
                            sessions.set(id, created);
                        },
                    });
                    await countingServer().connect(created as unknown as Transport);
                    transport = created;
                }
                response.on("finish", () => {
                    posts.push({ method: body.method, session, status: response.statusCode });
                });
                await transport.handleRequest(request, response, body);
            })();
        });
    });

    function countingServer(): Server {
        const server = new Server(
            { name: "counter-server", version: "1.0.0" },
            { capabilities: { tools: {} } },
        );
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: [{ name: "count", inputSchema: { type: "object" } }],
        }));
        server.setRequestHandler(CallToolRequestSchema, async () => {
            runs += 1;
            return { content: [{ type: "text", text: `run ${String(runs)}` }] };
        });
        return server;
    }

    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    if (address === null || typeof address === "string") throw new Error("No fixture port.");
    cleanups.push(async () => {
        for (const transport of sessions.values()) await transport.close();
        http.closeAllConnections();
        await new Promise<void>((resolve) => http.close(() => resolve()));
    });

    return {
        url: `http://127.0.0.1:${String(address.port)}/mcp`,
        posts: (): readonly SessionFixturePost[] => [...posts],
        runs: () => runs,
        /** Forget every session, as a restarted server or one that expired them would. */
        forgetSessions(): void {
            sessions.clear();
        },
        /** Answer the next tool call with `status` without running it. */
        failNextCall(status: number): void {
            failure = status;
        },
        refuseInitialize(): void {
            refuseInitialize = true;
        },
    };
}
