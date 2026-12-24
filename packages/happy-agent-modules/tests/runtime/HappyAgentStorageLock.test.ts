import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { acquireHappyAgentStorageLock } from "../../sources/runtime/HappyAgentStorageLock.js";
import { spawnHidden } from "../../sources/utils/hiddenChildProcess.js";

const createdDirectories = new Set<string>();

afterEach(async () => {
    await Promise.all(
        [...createdDirectories].map(async (directory) => {
            await rm(directory, { force: true, recursive: true });
        }),
    );
    createdDirectories.clear();
});

describe("acquireHappyAgentStorageLock", () => {
    it("enforces one live owner and permits the next owner after release", async () => {
        const directory = await createTestDirectory();
        const path = join(directory, "agent.lock");
        const first = await acquireHappyAgentStorageLock(path);

        await expect(acquireHappyAgentStorageLock(path)).rejects.toThrow(
            /already owned by process/u,
        );

        await first.release(createRootContext());
        const second = await acquireHappyAgentStorageLock(path);
        await second.release(createRootContext());
    });

    it("recovers a lock whose PID now belongs to a process started after it was written", async () => {
        const path = join(await createTestDirectory(), "agent.lock");
        await withLiveProcess(async (pid) => {
            // Exactly what every released version leaves behind when it does not shut down.
            await writeFile(path, JSON.stringify({ pid, token: "before-the-reboot" }));
            const beforeReboot = new Date(Date.now() - 60_000);
            await utimes(path, beforeReboot, beforeReboot);

            const lock = await acquireHappyAgentStorageLock(path);
            expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: process.pid });
            await lock.release(createRootContext());
        });
    });

    it("still refuses a lock written by another process that is running", async () => {
        const path = join(await createTestDirectory(), "agent.lock");
        await withLiveProcess(async (pid) => {
            const record = JSON.stringify({ pid, token: "still-running" });
            await writeFile(path, record);

            await expect(acquireHappyAgentStorageLock(path)).rejects.toThrow(
                `already owned by process ${String(pid)}`,
            );
            expect(await readFile(path, "utf8")).toBe(record);
        });
    });
});

async function withLiveProcess(work: (pid: number) => Promise<void>): Promise<void> {
    const child = spawnHidden(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
    });
    await once(child, "spawn");
    try {
        await work(child.pid!);
    } finally {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
    }
}

async function createTestDirectory(): Promise<string> {
    const scratch = resolve(import.meta.dirname, "../../../.context");
    await mkdir(scratch, { recursive: true });
    const directory = await mkdtemp(join(scratch, "happy-agent-lock-"));
    createdDirectories.add(directory);
    return directory;
}
