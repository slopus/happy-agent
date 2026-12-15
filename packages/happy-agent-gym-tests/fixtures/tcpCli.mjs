// Bun runs this entry in the launcher, supervisor and daemon. Only these test processes swap
// the standalone socket for a TCP listener. No CLI flag or environment switch ships in Agent.
import { mock } from "bun:test";
import { connect } from "node:net";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGymFetch } from "../../happy-agent-gym/sources/createGymFetch.ts";
import { getHappyDaemonPaths } from "../../happy-agent/dist/lifecycle/getHappyDaemonPaths.js";

const { directory } = getHappyDaemonPaths();
const endpoint = join(directory, "test-listener.json");
if (process.env.HAPPY_HOME_DIR !== join(process.env.HOME, "..", ".happy")) {
    throw new Error("The TCP CLI fixture requires its own throwaway installation.");
}

async function address() {
    const { port, pid } = JSON.parse(await readFile(endpoint, "utf8"));
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !Number.isSafeInteger(pid) || pid <= 1) {
        throw new Error("Invalid CLI test endpoint.");
    }
    return {port, pid};
}

const paths = await import("../../happy-agent/dist/socket/agentSocketPaths.js");
mock.module("../../happy-agent/dist/socket/agentSocketPaths.js", () => ({
    ...paths,
    async isAgentSocketListening() {
        const {port} = await address();
        return await new Promise((resolve) => {
            const socket = connect({host: "127.0.0.1", port});
            socket.once("error", () => resolve(false));
            socket.once("connect", () => {
                socket.destroy();
                resolve(true);
            });
        });
    },
}));
// TCP does not provide Unix peer credentials. The launching fixture supplies the peer identity.
// The CLI still verifies the real executable, parent and ownership before acting on it.
const peers = await import("../../happy-agent/dist/lifecycle/readSocketPeer.js");
mock.module("../../happy-agent/dist/lifecycle/readSocketPeer.js", () => ({
    ...peers,
    async readSocketPeer() {
        const {pid} = await address();
        const processInfo = await peers.describeLocalProcess(pid);
        return processInfo && {pid, uid:processInfo.uid};
    },
}));
const {waitForSocketRemoval} = await import("../../happy-agent/dist/lifecycle/waitForSocketRemoval.js");
mock.module("../../happy-agent/dist/lifecycle/waitForSocketRemoval.js", () => ({
    waitForSocketRemoval: (_path, timeout) => waitForSocketRemoval(endpoint, timeout),
}));
mock.module("../../happy-agent/dist/lifecycle/createUnixSocketFetch.js", () => ({
    createUnixSocketFetch() {
        let cached;
        return async (request, init) => {
            const {port} = await address();
            if (cached?.port !== port) cached = {port, fetch:createGymFetch(`http://127.0.0.1:${port}`)};
            return cached.fetch(request, init);
        };
    },
}));
if (process.argv[2] === "run" && process.env.HAPPY_AGENT_SUPERVISE !== "1") {
    const { startDaemonWithListener } = await import("../../happy-agent/dist/main.js");
    const { bindAgentHttpServer } = await import("../../happy-agent/dist/socket/AgentSocket.js");
    mock.module("../../happy-agent/dist/main.js", () => ({
        startHappyAgentDaemon: (options) => startDaemonWithListener(options, async (prepared) => {
            const server = await bindAgentHttpServer(prepared, "127.0.0.1", 0);
            try {
                await writeFile(`${endpoint}.new`, JSON.stringify({port: server.port, pid: process.pid}), { mode:0o600 });
                await rename(`${endpoint}.new`, endpoint);
            } catch (error) {
                await server.close();
                throw error;
            }
            return {...server, async close() {
                await server.close();
                await rm(endpoint, {force:true});
            }};
        }),
    }));
}
await import("../../happy-agent/dist/cli.js");
