import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { HappyAgentClient } from "@slopus/happy-agent-client";
import { describe, expect, it } from "vitest";
import { drainLocalProtocolServer } from "../sources/lifecycle/stopLocalProtocolServer.js";

describe("Windows authenticated daemon drain", () => {
    it.each([200, 401, 404])(
        "keeps the daemon running and handles HTTP %s truthfully",
        async (status) => {
            const token = randomUUID();
            const seen: string[] = [];
            let draining = false;
            const server = createServer((request, response) => {
                expect(request.headers.authorization).toBe(`Bearer ${token}`);
                seen.push(`${request.method} ${request.url}`);
                response.setHeader("content-type", "application/json");
                if (request.url === "/v0/drain") {
                    if (status !== 200) {
                        response
                            .writeHead(status)
                            .end(
                                JSON.stringify({ code: "unavailable", error: "Drain unavailable" }),
                            );
                        return;
                    }
                    draining = true;
                    response.end(JSON.stringify({ draining: true, pid: process.pid }));
                    return;
                }
                response.end(
                    JSON.stringify({
                        healthy: true,
                        ready: true,
                        status: "ready",
                        draining,
                        drainWaitingFor: [],
                        version: { protocol: 24, daemon: "0.0.0" },
                    }),
                );
            });
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            const address = server.address();
            if (address === null || typeof address === "string")
                throw new Error("Missing drain listener");
            const client = new HappyAgentClient({
                endpoint: `http://127.0.0.1:${address.port}`,
                token,
            });
            const progress: string[] = [];
            try {
                const result = drainLocalProtocolServer(client, (message) =>
                    progress.push(message),
                );
                if (status === 200) {
                    await result;
                    expect(progress).toContain("Daemon drain is complete.");
                    expect((await client.getHealth()).draining).toBe(true);
                } else {
                    await expect(result).rejects.toThrow();
                    expect(progress).not.toContain("Daemon drain is complete.");
                    expect((await client.getHealth()).draining).toBe(false);
                }
                expect(seen.some((path) => path.includes("shutdown"))).toBe(false);
            } finally {
                server.closeAllConnections();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            }
        },
    );
});
