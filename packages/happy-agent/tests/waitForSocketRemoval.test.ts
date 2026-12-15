import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { waitForSocketRemoval } from "../sources/lifecycle/waitForSocketRemoval.js";

it("waits until the listener path is removed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "happy-stop-"));
    // The waiter observes lstat/ENOENT, independently of the listener transport.
    const path = join(directory, "listener");
    await writeFile(path, "listening");
    try {
        expect(await waitForSocketRemoval(path, 80)).toBe(false);
        await rm(path);
        expect(await waitForSocketRemoval(path, 500)).toBe(true);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
