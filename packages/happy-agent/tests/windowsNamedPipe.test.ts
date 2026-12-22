import { loopbackTestPort } from "../../../scripts/loopbackTestPort.js";
import { randomUUID } from "node:crypto";
import { request, Server } from "node:http";
import { createRootContext } from "@steve.kite/stdlib";
import type { PreparedHappyAgentRuntime } from "@slopus/happy-agent-modules";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindNodeAgentSocket, removeInactiveAgentSocket } from "../sources/socket/AgentSocket.js";

// Keep the Windows lifecycle branch, and substitute only listener addresses and the
// platform predicate on non-Windows. Production probes still perform real connections.
let port = 0;
vi.mock("../sources/socket/agentSocketPaths.js", async (original) => {
    const paths = await original<typeof import("../sources/socket/agentSocketPaths.js")>();
    return {
        ...paths,
        isWindowsNamedPipe:
            process.platform === "win32"
                ? paths.isWindowsNamedPipe
                : (path: string) => path.startsWith("\\\\.\\pipe\\"),
    };
});
vi.mock("node:net", async (original) => {
    const net = await original<typeof import("node:net")>();
    return {
        ...net,
        connect(path: string) {
            expect(path).toMatch(/happy-test-/u);
            return net.connect({ host: "127.0.0.1", port });
        },
    };
});
afterEach(() => vi.restoreAllMocks());

describe("Windows local daemon transport", () => {
    it("serves HTTP, refuses a duplicate listener, and releases a named endpoint", async () => {
        const socketPath = `\\\\.\\pipe\\happy-test-${randomUUID()}`;
        port = await loopbackTestPort();
        const listen = Server.prototype.listen;
        vi.spyOn(Server.prototype, "listen").mockImplementation(function (
            this: Server,
            path: unknown,
        ) {
            expect(path).toBe(socketPath);
            this.once("listening", () => {
                const address = this.address();
                if (!address || typeof address === "string") throw new Error("Missing test port");
                port = address.port;
            });
            return listen.call(this, { host: "127.0.0.1", port });
        });
        const prepared = {
            context: () => createRootContext(),
            api: {
                handleRequest: async (
                    _ctx: unknown,
                    _request: unknown,
                    response: import("node:http").ServerResponse,
                ) => {
                    response.end("ready");
                },
            },
        } as unknown as PreparedHappyAgentRuntime;
        const server = await bindNodeAgentSocket(prepared, socketPath);
        try {
            const body = await new Promise<string>((resolve, reject) => {
                request({ host: "127.0.0.1", port, path: "/", agent: false }, (response) => {
                    let text = "";
                    response.setEncoding("utf8");
                    response.on("data", (chunk) => (text += chunk));
                    response.on("end", () => resolve(text));
                })
                    .on("error", reject)
                    .end();
            });
            expect(body).toBe("ready");
            await expect(bindNodeAgentSocket(prepared, socketPath)).rejects.toThrow();
        } finally {
            await server.close();
        }
        await removeInactiveAgentSocket(socketPath);
        const replacement = await bindNodeAgentSocket(prepared, socketPath);
        await replacement.close();
    });
});
