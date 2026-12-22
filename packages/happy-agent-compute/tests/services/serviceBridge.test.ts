import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { createServer, Socket, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectServiceBridge } from "../../sources/services/connectServiceBridge.js";
import { ServiceEndpointUnavailableError } from "../../sources/services/ServiceRuntimeErrors.js";

const sockets = new Set<Socket>();
const servers = new Set<Server>();

// Exercise the production authenticator and framing, substituting only the final dial.
vi.mock("node:net", async (importOriginal) => {
    const net = await importOriginal<typeof import("node:net")>();
    return {
        ...net,
        createConnection({ path }: { path: string }) {
            if (!path.startsWith("test-port:")) throw new Error("Missing service fixture port");
            return net.createConnection({ host: "127.0.0.1", port: Number(path.slice(10)) });
        },
    };
});
afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all(
        [...servers].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    servers.clear();
});

async function listener(connected: (socket: Socket) => void): Promise<string> {
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => undefined);
        socket.once("close", () => sockets.delete(socket));
        connected(socket);
    });
    servers.add(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing service fixture port");
    return `test-port:${address.port}`;
}

describe("private service bridge", () => {
    it("authenticates once and preserves application bytes arriving with the acknowledgement", async () => {
        const token = randomBytes(32).toString("hex");
        let presented = "";
        const path = await listener((socket) => {
            const authenticate = (data: Buffer) => {
                presented += data.toString("ascii");
                if (presented.length < 64) return;
                socket.removeListener("data", authenticate);
                socket.end(Buffer.concat([Buffer.from([1]), Buffer.from("application-data")]));
            };
            socket.on("data", authenticate);
        });
        const connections = new Set<Socket>();
        const socket = await connectServiceBridge(path, token, connections);
        sockets.add(socket);
        const received = await new Promise<string>((resolve, reject) => {
            let output = "";
            socket.on("data", (data: Buffer) => {
                output += data.toString("utf8");
            });
            socket.once("error", reject);
            socket.once("end", () => resolve(output));
            socket.resume();
        });
        expect(presented).toBe(token);
        expect(received).toBe("application-data");
    });
    it("treats a native endpoint refusal as unavailable without returning credentials", async () => {
        const path = await listener((socket) =>
            socket.once("data", () => socket.end(Buffer.from([0]))),
        );
        await expect(connectServiceBridge(path, "b".repeat(64), new Set())).rejects.toEqual(
            new ServiceEndpointUnavailableError(),
        );
    });
    it("rejects a revoked pending connection promptly", async () => {
        let received!: () => void;
        const authenticated = new Promise<void>((resolve) => {
            received = resolve;
        });
        const path = await listener((socket) => socket.once("data", received));
        const connections = new Set<Socket>();
        const connecting = connectServiceBridge(path, "c".repeat(64), connections);
        const rejected = expect(connecting).rejects.toBeInstanceOf(ServiceEndpointUnavailableError);
        await authenticated;
        for (const socket of connections) socket.destroy();
        await rejected;
    });
    it("caps connections before opening another socket", () => {
        const connections = new Set(Array.from({ length: 64 }, () => new Socket()));
        try {
            expect(() => connectServiceBridge("unused", "d".repeat(64), connections)).toThrow(
                /maximum number/u,
            );
        } finally {
            for (const socket of connections) socket.destroy();
        }
    });
});
