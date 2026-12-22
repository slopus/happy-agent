import { connect, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { loopbackAddress } from "./endpoint.js";

/** Simulate latency between two loopback daemons, preserving byte order in both directions. */
export async function startLatencyRelay(remoteUrl: string, roundTripMs: number) {
    const target = loopbackAddress(remoteUrl);
    const oneWayMs = roundTripMs / 2;
    /** Copies `from` into `to` with the one-way delay, ending and destroying `to` with it. */
    function delayed(from: Socket, to: Socket): void {
        from.on("data", (chunk: Buffer) => setTimeout(() => to.write(chunk), oneWayMs));
        from.once("end", () => setTimeout(() => to.end(), oneWayMs));
        from.once("close", () => setTimeout(() => to.destroy(), oneWayMs));
        from.on("error", () => undefined);
    }

    /** Every socket still open, so stopping need not wait for clients that keep theirs alive. */
    const open = new Set<Socket>();
    const track = (socket: Socket): void => {
        open.add(socket);
        socket.once("close", () => open.delete(socket));
    };
    const server = createServer((client) => {
        const remote = connect(target);
        track(client);
        track(remote);
        delayed(client, remote);
        delayed(remote, client);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
        throw new Error("The relay did not bind TCP.");
    return {
        carrier: `http://127.0.0.1:${address.port}`,
        async close() {
            const closed = once(server, "close");
            server.close();
            for (const socket of open) socket.destroy();
            await closed;
        },
    };
}
