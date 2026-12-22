import { expect, test, mock } from "bun:test";
import { spawnHidden } from "../../sources/utils/hiddenChildProcess.ts";

import {
    readSocketPeer,
    describeLocalProcess,
    isHappyAgentProcess,
} from "../../sources/lifecycle/readSocketPeer.ts";

// TCP has no LOCAL_PEERPID or SO_PEERCRED. Exercise the native ABI adapter at the libc
// boundary, and continue to query the OS for a real TCP listener's executable and owner.
test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "decodes peer credentials and identifies a foreign listener",
    async () => {
        const listener = spawnHidden(
            "node",
            [
                "-e",
                `require("node:net").createServer().listen(0,"127.0.0.1",()=>console.log("ready"))`,
            ],
            { stdio: ["ignore", "pipe", "inherit"] },
        );
        try {
            await new Promise((resolve, reject) => {
                listener.stdout.once("data", resolve);
                listener.once("error", reject);
                listener.once("exit", () => reject(new Error("No listener")));
            });
            let closed = 0;
            const library = {
                socket: () => 5,
                connect: (_fd, bytes) => (bytes.subarray(2, 6).toString() === "peer" ? 0 : -1),
                getsockopt: (_fd, _level, _kind, credentials) => {
                    credentials[0] = listener.pid;
                    if (process.platform === "linux") credentials[1] = process.getuid();
                    return 0;
                },
                getpeereid: (_fd, uid) => {
                    uid[0] = process.getuid();
                    return 0;
                },
                close: () => {
                    closed++;
                    return 0;
                },
            };
            const ffi = await import("bun:ffi");
            const dlopen = ffi.dlopen;
            mock.module("bun:ffi", () => ({
                ...ffi,
                dlopen: (name, symbols) =>
                    symbols.socket ? { symbols: library, close() {} } : dlopen(name, symbols),
            }));
            expect(await readSocketPeer("peer")).toEqual({
                pid: listener.pid,
                uid: process.getuid(),
            });
            expect(await readSocketPeer("missing")).toBeUndefined();
            expect(closed).toBe(2);
            const described = await describeLocalProcess(listener.pid);
            expect(described).toMatchObject({ parentPid: process.pid, uid: process.getuid() });
            expect(described.executable).toMatch(/[\/]node$/);
            expect(isHappyAgentProcess(described)).toBe(false);
        } finally {
            const exited = new Promise((resolve) => listener.once("exit", resolve));
            if (listener.kill("SIGKILL")) await exited;
        }
    },
);
