import { chmod, mkdir, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import {
    isAgentSocketListening,
    isWindowsNamedPipe,
    readAgentSocketInformation,
} from "./agentSocketPaths.js";
import { AgentSocketInUseError } from "./AgentSocketInUseError.js";

import {
    socketRejectionBody,
    type HappyAgentConfiguration,
    type PreparedHappyAgentRuntime,
} from "@slopus/happy-agent-modules";

import { unknownTunnelRejection } from "./unknownTunnelRejection.js";

export interface AgentDaemonPaths {
    readonly agentHome: string;
    readonly socketPath: string;
    readonly tokenPath: string;
}

/** What a listener serves, and who hears about each request once it is answered. */
export interface AgentTransportRuntime extends PreparedHappyAgentRuntime {
    readonly onAnswered?: (request: IncomingMessage, response: ServerResponse) => void;
}

export interface BoundAgentSocket {
    readonly socketPath: string;
    close(): Promise<void>;
}

export interface BoundAgentHttpServer {
    readonly host: string;
    readonly port: number;
    readonly url: string;
    close(options?: { readonly gracePeriodMs?: number }): Promise<void>;
}

export function resolveAgentDaemonPaths(configuration: HappyAgentConfiguration): AgentDaemonPaths {
    return {
        agentHome: configuration.paths.agentHome,
        socketPath: configuration.paths.socketPath,
        tokenPath: configuration.paths.tokenPath,
    };
}

export async function bindAgentSocket(prepared: AgentTransportRuntime): Promise<BoundAgentSocket> {
    const paths = resolveAgentDaemonPaths(prepared.configuration);
    if ("bun" in process.versions) {
        const { bindBunAgentSocket } = await import("./bindBunAgentSocket.js");
        return await bindBunAgentSocket(prepared, paths);
    }
    return await bindNodeAgentSocket(prepared, paths.socketPath);
}

export async function bindNodeAgentSocket(
    prepared: AgentTransportRuntime,
    socketPath: string,
): Promise<BoundAgentSocket> {
    await prepareAgentSocketPath(socketPath);
    const { connections, server } = createAgentHttpServer(prepared);

    const previousUmask = process.umask(0o077);
    try {
        await listenOnSocket(server, socketPath);
        if (!isWindowsNamedPipe(socketPath)) await chmod(socketPath, 0o600);
    } catch (error) {
        await closeServer(server, connections, socketPath).catch(() => undefined);
        throw error;
    } finally {
        process.umask(previousUmask);
    }

    let closing: Promise<void> | undefined;
    return {
        socketPath,
        close: () => {
            closing ??= closeServer(server, connections, socketPath);
            return closing;
        },
    };
}

/** Bind the team API to an authenticated TCP HTTP listener. */
export async function bindAgentHttpServer(
    prepared: AgentTransportRuntime,
    host: string,
    port: number,
): Promise<BoundAgentHttpServer> {
    if ("bun" in process.versions) {
        const { bindBunAgentHttpServer } = await import("./bindBunAgentHttpServer.js");
        return await bindBunAgentHttpServer(prepared, host, port);
    }
    return await bindNodeAgentHttpServer(prepared, host, port);
}

/** Internal HTTP handler listener, also used behind Bun's native transport. */
export async function bindNodeAgentHttpServer(
    prepared: AgentTransportRuntime,
    host: string,
    port: number,
): Promise<BoundAgentHttpServer> {
    const { connections, server } = createAgentHttpServer(prepared);
    try {
        await listenOnTcp(server, host, port);
    } catch (error) {
        await closeHttpServer(server, connections).catch(() => undefined);
        throw error;
    }
    const address = server.address();
    if (address === null || typeof address === "string") {
        await closeHttpServer(server, connections);
        throw new Error("The Happy Agent team HTTP listener has no TCP address.");
    }
    const boundHost = address.address;
    const boundPort = address.port;
    let closing: Promise<void> | undefined;
    return {
        host: boundHost,
        port: boundPort,
        url: `http://${urlHost(boundHost)}:${String(boundPort)}`,
        close: (options) => {
            closing ??= closeHttpServer(server, connections, options?.gracePeriodMs);
            return closing;
        },
    };
}

function createAgentHttpServer(prepared: AgentTransportRuntime): {
    readonly connections: Set<Socket>;
    readonly server: Server;
} {
    const connections = new Set<Socket>();
    const server = createServer((request, response) => {
        void prepared.api
            .handleRequest(prepared.context("http-request"), request, response)
            .then(() => prepared.onAnswered?.(request, response))
            .catch((error: unknown) => {
                sendUnexpectedError(response, error);
            });
    });
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    server.requestTimeout = 30_000;
    server.on("connection", (socket) => {
        connections.add(socket);
        socket.once("close", () => connections.delete(socket));
    });
    server.on("upgrade", (request, socket, head) => {
        void prepared.api
            .handleUpgrade(prepared.context("websocket-upgrade"), request, socket as Socket, head)
            .then((handled) => {
                if (!handled) socket.destroy();
            })
            .catch(() => socket.destroy());
    });
    server.on("connect", (request, socket, head) => {
        void prepared.api
            .handleConnect(prepared.context("http-connect"), request, socket as Socket, head)
            .then((handled) => {
                if (!handled) endUnknownTunnel(socket);
            })
            .catch(() => socket.destroy());
    });
    return { connections, server };
}

function endUnknownTunnel(socket: import("node:stream").Duplex): void {
    const body = JSON.stringify(socketRejectionBody(unknownTunnelRejection));
    socket.end(
        "HTTP/1.1 404 Not Found\r\n" +
            "Content-Type: application/json; charset=utf-8\r\n" +
            "Cache-Control: no-store\r\n" +
            `Content-Length: ${String(Buffer.byteLength(body))}\r\n` +
            "Connection: close\r\n\r\n" +
            body,
    );
}

export async function prepareAgentSocketPath(socketPath: string): Promise<void> {
    if (isWindowsNamedPipe(socketPath)) {
        if (await isAgentSocketListening(socketPath)) {
            throw new AgentSocketInUseError(socketPath);
        }
        return;
    }
    if (Buffer.byteLength(socketPath) > 103) {
        throw new Error("The Happy agent socket path is too long for a Unix socket.");
    }
    await mkdir(dirname(socketPath), { mode: 0o700, recursive: true });
    let information;
    try {
        information = await readAgentSocketInformation(socketPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    if (!information.isSocket()) {
        throw new Error(`Refusing to replace a non-socket path: ${socketPath}`);
    }
    if (
        process.getuid !== undefined &&
        typeof information.uid === "number" &&
        information.uid !== process.getuid()
    ) {
        throw new Error(`Refusing to replace a socket owned by another user: ${socketPath}`);
    }
    if (await isAgentSocketListening(socketPath)) {
        throw new AgentSocketInUseError(socketPath);
    }
    await unlink(socketPath);
}

/** Remove an inactive socket left by an interrupted daemon without preparing a new listener. */
export async function removeInactiveAgentSocket(socketPath: string): Promise<void> {
    if (isWindowsNamedPipe(socketPath)) return;
    let information;
    try {
        information = await readAgentSocketInformation(socketPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    if (!information.isSocket()) return;
    if (
        process.getuid !== undefined &&
        typeof information.uid === "number" &&
        information.uid !== process.getuid()
    ) {
        throw new Error(`Refusing to remove a socket owned by another user: ${socketPath}`);
    }
    if (await isAgentSocketListening(socketPath)) {
        throw new AgentSocketInUseError(socketPath);
    }
    await unlink(socketPath);
}

async function listenOnSocket(server: Server, socketPath: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const failed = (error: Error): void => {
            server.off("listening", listening);
            reject(error);
        };
        const listening = (): void => {
            server.off("error", failed);
            resolve();
        };
        server.once("error", failed);
        server.once("listening", listening);
        server.listen(socketPath);
    });
}

async function listenOnTcp(server: Server, host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const failed = (error: Error): void => {
            server.off("listening", listening);
            reject(error);
        };
        const listening = (): void => {
            server.off("error", failed);
            resolve();
        };
        server.once("error", failed);
        server.once("listening", listening);
        server.listen({ host, port });
    });
}

async function closeServer(
    server: Server,
    connections: Set<Socket>,
    socketPath: string,
): Promise<void> {
    for (const connection of connections) connection.destroy();
    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
    }).catch((error: unknown) => {
        if (!(error instanceof Error) || !/not running/i.test(error.message)) throw error;
    });
    if (isWindowsNamedPipe(socketPath)) return;
    try {
        const information = await readAgentSocketInformation(socketPath);
        if (
            information.isSocket() &&
            (process.getuid === undefined ||
                typeof information.uid !== "number" ||
                information.uid === process.getuid())
        ) {
            await unlink(socketPath);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

async function closeHttpServer(
    server: Server,
    connections: Set<Socket>,
    gracePeriodMs = 0,
): Promise<void> {
    const force = () => {
        for (const connection of connections) connection.destroy();
    };
    const timer = gracePeriodMs > 0 ? setTimeout(force, gracePeriodMs) : undefined;
    timer?.unref();
    if (timer === undefined) force();
    try {
        await new Promise<void>((resolve, reject) => {
            server.close((error) => (error === undefined ? resolve() : reject(error)));
        }).catch((error: unknown) => {
            if (!(error instanceof Error) || !/not running/i.test(error.message)) throw error;
        });
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

function urlHost(host: string): string {
    return host.includes(":") ? `[${host}]` : host;
}

function sendUnexpectedError(response: ServerResponse, error: unknown): void {
    if (response.headersSent || response.writableEnded) {
        response.destroy(error instanceof Error ? error : undefined);
        return;
    }
    response.statusCode = 500;
    response.setHeader("cache-control", "no-store");
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ error: "An unexpected error occurred.", code: "internal" }));
}
