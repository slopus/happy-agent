import {
    pluginHttpTarget,
    listenForPluginTests,
    testHostToken,
} from "../sources/pluginHttpTarget.js";
import { createServer, type Server } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import {
    createHappyPluginClient,
    HappyPluginApiError,
    HAPPY_PLUGIN_MAX_FILE_BYTES,
} from "../sources/index.js";

const servers: Server[] = [];

afterEach(async () => {
    await Promise.all(servers.splice(0).map(closeServer));
});

describe("happy-plugins client", () => {
    it("keeps real credentials on the private transport and rejects malformed test addresses", () => {
        const socketPath = "/private/plugin.sock";
        expect(pluginHttpTarget({ socketPath, token: "daemon-credential" })).toEqual({
            socketPath,
        });
        expect(() =>
            pluginHttpTarget({ socketPath: "happy-plugin-test:1234", token: "daemon-credential" }),
        ).toThrow("test host credential");
        for (const port of ["-1", "0", "65536", " 10", "1e2", "123/other"]) {
            expect(() =>
                pluginHttpTarget({
                    socketPath: `happy-plugin-test:${port}`,
                    token: testHostToken(),
                }),
            ).toThrow();
        }
    });

    it("reports readiness through an explicit startup declaration", async () => {
        const token = testHostToken();
        const server = createServer((request, response) => {
            expect(request.method).toBe("POST");
            expect(request.url).toBe("/ready");
            response.end("{}");
        });
        servers.push(server);
        const socketPath = await listenForPluginTests(server);

        await expect(
            createHappyPluginClient({ socketPath, token }).ready("Ready."),
        ).resolves.toBeUndefined();
    });

    it("authenticates over the test host connection and validates the response schema", async () => {
        const token = testHostToken();
        const server = createServer((request, response) => {
            expect(request.headers.authorization).toBe(`Bearer ${token}`);
            expect(request.method).toBe("GET");
            expect(request.url).toBe("/projects");
            const body = JSON.stringify({
                projects: [{ id: "project-1", name: "Happy", path: "/workspace" }],
            });
            response.writeHead(200, {
                "content-length": Buffer.byteLength(body),
                "content-type": "application/json",
            });
            response.end(body);
        });
        servers.push(server);
        const socketPath = await listenForPluginTests(server);

        const client = createHappyPluginClient({ socketPath, token });
        await expect(client.projects.list()).resolves.toEqual([
            { id: "project-1", name: "Happy", path: "/workspace" },
        ]);
    });

    it("rejects invalid daemon responses through the TypeBox schema", async () => {
        const token = testHostToken();
        const server = createServer((_request, response) => {
            response.end(JSON.stringify({ projects: [{ name: "Missing fields" }] }));
        });
        servers.push(server);
        const socketPath = await listenForPluginTests(server);

        const client = createHappyPluginClient({ socketPath, token });
        await expect(client.projects.list()).rejects.toThrow();
    });

    it("reads provider-neutral usage for application actions", async () => {
        const token = testHostToken();
        const server = createServer((request, response) => {
            expect(request.url).toBe("/provider-usage");
            response.end(
                JSON.stringify({
                    providers: [
                        {
                            checkedAt: 42,
                            error: null,
                            providerId: "codex-work",
                            tokens: {
                                inferences: 3,
                                input: 120,
                                output: 45,
                                total: 165,
                                turns: 2,
                            },
                            usage: {
                                capturedAt: 40,
                                credits: null,
                                exhausted: false,
                                planName: "Team",
                                providerId: "codex-work",
                                vendor: "codex",
                                windows: {
                                    fiveHour: {
                                        durationMs: 18_000_000,
                                        resetsAt: 100,
                                        startsAt: 0,
                                        usedPercent: 25,
                                    },
                                    monthly: null,
                                    weekly: null,
                                },
                            },
                        },
                    ],
                }),
            );
        });
        servers.push(server);
        const socketPath = await listenForPluginTests(server);

        await expect(
            createHappyPluginClient({ socketPath, token }).providers.usage(),
        ).resolves.toMatchObject([{ providerId: "codex-work", usage: { vendor: "codex" } }]);
    });

    it("surfaces daemon errors and missing injected settings in human language", async () => {
        const token = testHostToken();
        const server = createServer((_request, response) => {
            response.writeHead(409);
            response.end(JSON.stringify({ error: "The workspace already exists." }));
        });
        servers.push(server);
        const socketPath = await listenForPluginTests(server);

        const client = createHappyPluginClient({ socketPath, token });
        await expect(client.projects.list()).rejects.toEqual(
            new HappyPluginApiError(409, "The workspace already exists."),
        );
        await expect(
            createHappyPluginClient({ socketPath: "", token: "" }).projects.list(),
        ).rejects.toThrow("HAPPY_PLUGIN_SOCKET_PATH");
    });

    it("rejects workspace file content over the UTF-8 byte limit before sending", async () => {
        const client = createHappyPluginClient({
            socketPath: "/unused/plugin.sock",
            token: testHostToken(),
        });
        await expect(
            client.workspaces.files.write({
                content: "€".repeat(Math.floor(HAPPY_PLUGIN_MAX_FILE_BYTES / 2)),
                path: "report.txt",
                workspaceId: "workspace-1",
            }),
        ).rejects.toThrow(
            `Workspace file content cannot exceed ${String(HAPPY_PLUGIN_MAX_FILE_BYTES)} UTF-8 bytes.`,
        );
    });

    it("does not retain finite connections across clients or daemon restarts", async () => {
        const token = testHostToken();
        const activeConnections = new Set<object>();
        let connectionCount = 0;
        const createProjectServer = () => {
            const server = createServer((_request, response) => {
                const body = JSON.stringify({ projects: [] });
                response.writeHead(200, {
                    "content-length": Buffer.byteLength(body),
                    "content-type": "application/json",
                });
                response.end(body);
            });
            server.on("connection", (socket) => {
                connectionCount += 1;
                activeConnections.add(socket);
                socket.once("close", () => activeConnections.delete(socket));
            });
            servers.push(server);
            return server;
        };
        let server = createProjectServer();
        let socketPath = await listenForPluginTests(server);
        const firstClient = createHappyPluginClient({
            get socketPath() {
                return socketPath;
            },
            token,
        });
        const secondClient = createHappyPluginClient({ socketPath, token });

        await firstClient.projects.list();
        await secondClient.projects.list();
        await closeServer(server);
        server = createProjectServer();
        socketPath = await listenForPluginTests(server);
        await firstClient.projects.list();

        expect(connectionCount).toBe(3);
        await expect.poll(() => activeConnections.size).toBe(0);
    });
});

function closeServer(server: Server): Promise<void> {
    if (!server.listening) {
        server.closeAllConnections();
        return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
    });
}
