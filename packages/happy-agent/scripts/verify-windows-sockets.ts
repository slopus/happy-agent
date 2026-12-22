import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { createRequire } from "node:module";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { bindBunAgentHttpServer } from "../sources/socket/bindBunAgentHttpServer.ts";
import { bindNodeAgentHttpServer } from "../sources/socket/AgentSocket.ts";
import { randomBytes } from "node:crypto";
import { testEnvironment } from "../../../scripts/testScratch.ts";
import { checkBinaryKeepAlive } from "./check-binary-keepalive.mjs";
import { dirname, join } from "node:path";
import { WorkspaceProxy } from "@slopus/happy-agent-modules";

const modulesRequire = createRequire(
    new URL("../../happy-agent-modules/package.json", import.meta.url),
);
// Exercise the installed Node client, including its upgrade error handling.
const WebSocket = modulesRequire(
    join(dirname(modulesRequire.resolve("ws/package.json")), "lib/websocket.js"),
);
type Target = { host: string; port: number };
const token = randomBytes(32).toString("hex");
/** Admitted, but naming no network: the bridge must refuse its tunnels, never connect natively. */
const routeless = randomBytes(32).toString("hex");
const home = await mkdtemp(join(testEnvironment().TMPDIR!, "happy-transport-proof-"));
await writeFile(`${home}/unrelated.txt`, "PRESERVE");

function get(endpoint: Target, path = "/v0/health", proxyAuthorization?: string) {
    return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const req = request(
            {
                ...endpoint,
                path,
                headers: {
                    authorization: `Bearer ${token}`,
                    ...(proxyAuthorization === undefined
                        ? {}
                        : { "proxy-authorization": proxyAuthorization }),
                },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (b) => chunks.push(b));
                res.on("error", reject);
                res.on("end", () =>
                    resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }),
                );
            },
        );
        req.on("error", reject);
        req.setTimeout(10000, () => req.destroy(Error("request timeout")));
        req.end();
    });
}

async function checkWebSocket(endpoint: Target, credential: string, expectedStatus: number) {
    const socket = new WebSocket(
        `ws://${endpoint.host}:${endpoint.port}/v0/workspaces/project/terminals/terminal/attach`,
        {
            headers: { authorization: `Bearer ${credential}` },
            handshakeTimeout: 5000,
            perMessageDeflate: false,
        },
    );
    const payload = Buffer.from([0, 255, 1, 128, 13, 10, 42]);
    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(Error("WebSocket echo timed out")), 5000);
            const finish = (error?: unknown) => {
                clearTimeout(timer);
                error ? reject(error) : resolve();
            };
            socket.on("error", finish);
            socket.once("unexpected-response", (_request: unknown, response: any) => {
                response.resume();
                try {
                    assert.equal(response.statusCode, expectedStatus);
                    finish();
                } catch (error) {
                    finish(error);
                }
            });
            socket.once("open", () => {
                try {
                    assert.equal(expectedStatus, 101);
                    socket.send(payload);
                } catch (error) {
                    finish(error);
                }
            });
            socket.once("message", (data: Buffer, binary: boolean) => {
                try {
                    assert.equal(binary, true);
                    assert.deepEqual(Buffer.from(data), payload);
                    finish();
                } catch (error) {
                    finish(error);
                }
            });
        });
    } finally {
        socket.terminate();
    }
}

function openTunnel(endpoint: Target, credential: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
        const socket = connect(endpoint);
        let received = Buffer.alloc(0);
        const timer = setTimeout(() => finish(Error("CONNECT timed out")), 5000);
        const finish = (error?: Error, head?: Buffer) => {
            clearTimeout(timer);
            socket.off("data", data);
            socket.off("error", finish);
            if (error) {
                socket.destroy();
                reject(error);
            } else {
                if (head?.length) socket.unshift(head);
                resolve(socket);
            }
        };
        const data = (chunk: Buffer) => {
            received = Buffer.concat([received, chunk]);
            const end = received.indexOf("\r\n\r\n");
            if (end < 0) return;
            const status = /^HTTP\/1\.1 (\d+)/.exec(received.toString())?.[1];
            finish(
                status === "200" ? undefined : Error(`CONNECT returned ${status}`),
                received.subarray(end + 4),
            );
        };
        socket.on("data", data);
        socket.once("error", finish);
        socket.once("connect", () =>
            socket.write(
                `CONNECT /v0/workspaces/project/proxy HTTP/1.1\r\nHost: happy-agent\r\nAuthorization: Bearer ${credential}\r\n\r\n`,
            ),
        );
    });
}

function closes(socket: Socket): Promise<void> {
    return new Promise((resolve, reject) => {
        if (socket.destroyed) return resolve();
        const timer = setTimeout(() => reject(Error("A refused tunnel stayed open")), 5000);
        socket.once("close", () => {
            clearTimeout(timer);
            resolve();
        });
    });
}

function listening(server: Server): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve(server.address() as AddressInfo));
    });
}

function exchange(socket: Socket, bytes: string, expected: string): Promise<void> {
    return new Promise((resolve, reject) => {
        let received = "";
        const timer = setTimeout(() => finish(Error("Tunnel response timed out")), 5000);
        const finish = (error?: Error) => {
            clearTimeout(timer);
            socket.off("data", data);
            socket.off("error", finish);
            socket.off("close", closed);
            error ? reject(error) : resolve();
        };
        const data = (chunk: Buffer) => {
            received += chunk.toString();
            if (received.includes(expected)) finish();
            else if (received.length > 65536) finish(Error("Unexpected tunnel response"));
        };
        // A refusal closes the tunnel at once; report what arrived instead of waiting out the timer.
        const closed = () => finish(Error(`Tunnel closed after ${JSON.stringify(received)}`));
        socket.on("data", data);
        socket.once("error", finish);
        socket.once("close", closed);
        socket.write(bytes);
    });
}

for (let round = 0; round < 2; round++) {
    // What the workspace reaches. Only the attachment's route can open these: `example.test` has
    // no DNS entry, and every connection the route opens is recorded.
    const site = createServer((_req, res) => res.end("ROUTED_OK"));
    const target = createServer((_req, res) => res.end("TCP_OK"));
    const [siteAddress, targetAddress] = await Promise.all([listening(site), listening(target)]);
    const dialed: string[] = [];
    const workspaceNetwork = async (host: string, port: number): Promise<Socket> => {
        dialed.push(`${host}:${port}`);
        const destination =
            host === "example.test" && port === 80
                ? siteAddress
                : host === "127.0.0.1" && port === targetAddress.port
                  ? targetAddress
                  : undefined;
        if (destination === undefined) throw Error(`Unexpected destination ${host}:${port}`);
        const socket = connect({ host: "127.0.0.1", port: destination.port, allowHalfOpen: true });
        await new Promise<void>((resolve, reject) => {
            socket.once("connect", resolve);
            socket.once("error", reject);
        });
        return socket;
    };
    // The real internal proxy listener the Bun bridge forwards every tunnel to.
    const workspaceProxy = new WorkspaceProxy();
    const prepared = {
        context: () => ({}),
        api: {
            handleRequest: async (_ctx: unknown, req: any, res: any) => {
                if (req.headers.authorization !== `Bearer ${token}`) {
                    res.statusCode = 401;
                    res.end("UNAUTHORIZED");
                } else if (req.url === "/v0/health") res.end("HTTP_OK");
                else {
                    res.statusCode = req.url === "/v0/cloud/auth/start" ? 400 : 404;
                    res.end("NOT_FOUND");
                }
            },
            handleUpgrade: async () => false,
            handleConnect: async () => false,
            // The private socket is never the public transport, so nothing is refused here.
            publicSocketRejection: async () => undefined,
            listenWorkspaceProxyTcp: () => workspaceProxy.listenTcp(),
            prepareWorkspaceProxySocket: async (
                _ctx: unknown,
                _path: string,
                authorization: string,
            ) =>
                authorization === `Bearer ${token}`
                    ? { handled: true, route: workspaceProxy.route(workspaceNetwork) }
                    : authorization === `Bearer ${routeless}`
                      ? { handled: true }
                      : {
                            handled: true,
                            rejection: {
                                status: 401,
                                code: "unauthorized",
                                message: "Unauthorized",
                            },
                        },
            prepareLiveSocket: async () => ({ handled: false }),
            prepareWorkspaceProxyWebSocket: async () => ({ handled: false }),
            prepareBridgeSocket: async () => ({ handled: false }),
            prepareRunnerSocket: () => ({ handled: false }),
            prepareExportedBotSocket: async () => ({ handled: false }),
            prepareTerminalSocket: async (_ctx: unknown, _path: string, authorization: string) => {
                await new Promise((resolve) => setImmediate(resolve));
                return authorization === `Bearer ${token}`
                    ? { handled: true, attach: (stream: any) => stream.pipe(stream) }
                    : {
                          handled: true,
                          rejection: { status: 401, code: "unauthorized", message: "Unauthorized" },
                      };
            },
        },
    };
    let bound, direct;
    try {
        bound = await bindBunAgentHttpServer(prepared as any, "127.0.0.1", 0);
        const endpoint = { host: bound.host, port: bound.port };
        assert.equal((await get(endpoint)).body, "HTTP_OK");
        direct = await bindNodeAgentHttpServer(prepared as any, "127.0.0.1", 0);
        assert.equal((await get(direct)).body, "HTTP_OK");
        // Reaching the private hop with valid hop auth still requires a workspace route.
        const hop = await workspaceProxy.listenTcp();
        assert.equal(
            (
                await get(
                    { host: "127.0.0.1", port: hop.port },
                    "http://example.test/",
                    hop.authorization,
                )
            ).status,
            502,
        );
        await checkBinaryKeepAlive(endpoint, token);
        await checkWebSocket(endpoint, "invalid", 401);
        await checkWebSocket(endpoint, token, 101);
        await checkWebSocket(endpoint, token, 101);
        await assert.rejects(openTunnel(endpoint, "invalid"), /401/);
        for (const first of [
            "GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n",
            `CONNECT 127.0.0.1:${targetAddress.port} HTTP/1.1\r\nHost: 127.0.0.1:${targetAddress.port}\r\n\r\n`,
        ]) {
            const tunnel = await openTunnel(endpoint, routeless);
            try {
                await exchange(tunnel, first, "HTTP/1.1 502 ");
                await closes(tunnel);
            } finally {
                tunnel.destroy();
            }
        }
        assert.deepEqual(dialed, []);
        for (const nested of [false, true]) {
            const tunnel = await openTunnel(endpoint, token);
            try {
                if (nested)
                    await exchange(
                        tunnel,
                        `CONNECT 127.0.0.1:${targetAddress.port} HTTP/1.1\r\nHost: 127.0.0.1:${targetAddress.port}\r\n\r\n`,
                        "HTTP/1.1 200 Connection Established\r\n\r\n",
                    );
                for (let requestIndex = 0; requestIndex < 2; requestIndex++) {
                    await exchange(
                        tunnel,
                        `GET ${nested ? "/" : "http://example.test/"} HTTP/1.1\r\nHost: example.test\r\nConnection: keep-alive\r\n\r\n`,
                        nested ? "TCP_OK" : "ROUTED_OK",
                    );
                }
            } finally {
                tunnel.destroy();
            }
        }
        assert.deepEqual(dialed, [
            "example.test:80",
            "example.test:80",
            `127.0.0.1:${targetAddress.port}`,
        ]);
        console.log(
            `PASS round ${round + 1}: loopback HTTP keep-alive, internal authenticated HTTP/proxy, authenticated binary WebSocket/reconnect, CONNECT/inner HTTP keep-alive/nested TCP through the attachment's route, route-less tunnels refused`,
        );
    } finally {
        await direct?.close();
        await bound?.close();
        await workspaceProxy.close();
        site.closeAllConnections();
        target.closeAllConnections();
        await Promise.all(
            [site, target].map(
                (server) => new Promise<void>((resolve) => server.close(() => resolve())),
            ),
        );
    }
}
assert.equal(await readFile(`${home}/unrelated.txt`, "utf8"), "PRESERVE");
console.log("PASS restart with unrelated file preserved");
process.exit(0);
