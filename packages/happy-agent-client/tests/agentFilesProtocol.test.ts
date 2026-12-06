import { describe, expect, it } from "vitest";

import { HappyAgentClient } from "../sources/index.js";

describe("agent-scoped files and proxy", () => {
    it("reads an agent's files on one computer by the agent alone", async () => {
        const requests: Request[] = [];
        const client = new HappyAgentClient({
            endpoint: "http://cluster/prefix",
            token: "credential",
            fetch: async (input, init) => {
                requests.push(new Request(input, init));
                return Response.json({});
            },
        });
        const computerId = "01a210e0-5761-71e7-8f1c-71e152903c41";

        await client.getAgentFileTree("agent1", { computerId, path: "src", limit: 10 });
        await client.readAgentFile("agent1", { computerId, path: "src/a.ts" });
        await client.readAgentFileRevision("agent1", {
            computerId,
            path: "src/a.ts",
            revision: "HEAD",
        });

        const [tree, file, revision] = requests.map((request) => new URL(request.url));
        expect(tree?.pathname).toBe("/prefix/v0/agents/agent1/file-tree");
        expect(Object.fromEntries(tree!.searchParams)).toEqual({
            computerId,
            path: "src",
            limit: "10",
        });
        expect(file?.pathname).toBe("/prefix/v0/agents/agent1/file");
        expect(Object.fromEntries(file!.searchParams)).toEqual({ computerId, path: "src/a.ts" });
        expect(revision?.pathname).toBe("/prefix/v0/agents/agent1/file-revision");
        expect(Object.fromEntries(revision!.searchParams)).toEqual({
            computerId,
            path: "src/a.ts",
            revision: "HEAD",
        });
        expect(requests.every((request) => request.method === "GET")).toBe(true);
    });

    it("addresses an agent's proxy without a workspace", async () => {
        const paths: string[] = [];
        const client = new HappyAgentClient({
            endpoint: "http://cluster/prefix?transport=key",
            token: "credential",
            fetch: async (input, init) => {
                paths.push(new URL(new Request(input, init).url).pathname);
                return Response.json({ networkId: "host" });
            },
        });

        const proxy = new URL(client.agentProxyUrl("agent1"));
        expect(proxy.pathname).toBe("/prefix/v0/agents/agent1/proxy");
        expect(proxy.searchParams.get("transport")).toBe("key");
        expect(new URL(client.agentProxyWebSocketUrl("agent1")).pathname).toBe(
            "/prefix/v0/agents/agent1/proxy/websocket",
        );
        expect(await client.getAgentNetwork("agent1")).toEqual({ networkId: "host" });
        expect(paths).toEqual(["/prefix/v0/agents/agent1/proxy"]);
    });
});
