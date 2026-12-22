import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import {
    daemonLogOffset,
    readDaemonStartupError,
} from "../sources/lifecycle/readDaemonStartupError.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
    await Promise.all(
        temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

it("reads the last error this start printed, skipping stacks, supervisor lines and older output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "happy-agent-startup-error-"));
    temporaryDirectories.push(directory);
    const logPath = join(directory, "daemon.log");
    await writeFile(logPath, "Error: an older start failed differently.\n");
    const offset = await daemonLogOffset(logPath);
    await appendFile(
        logPath,
        [
            "Error: The Happy agent store is already owned by process 812.",
            "    at zRH (/$bunfs/root/happy-agent-darwin-arm64:25792:117)",
            "2026-12-21T00:27:22.863Z supervisor: the daemon exited unexpectedly with exit code 1 after 1 s; restarting in 1 s.",
            "LibsqlError: SQLITE_NOTADB: file is not a database",
            "    at async Ize (/$bunfs/root/happy-agent-darwin-arm64:25516:10956)",
            "2026-12-21T00:27:25.062Z supervisor: the daemon exited unexpectedly with exit code 1 after 1 s; restarting in 2 s.",
            "",
        ].join("\n"),
    );

    await expect(readDaemonStartupError(logPath, offset)).resolves.toBe(
        "LibsqlError: SQLITE_NOTADB: file is not a database",
    );
    await expect(readDaemonStartupError(join(directory, "missing.log"), 0)).resolves.toBe(
        undefined,
    );
});
