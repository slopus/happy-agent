import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { syncBinaryAssets } from "../scripts/syncBinaryAssets.js";

const cleanup: string[] = [];
afterEach(async () => {
    for (const path of cleanup.splice(0)) await rm(path, { force: true, recursive: true });
});

const DAYS_AGO = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

async function folder(path: string, old: boolean): Promise<void> {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "file"), "x");
    if (old) await utimes(path, DAYS_AGO, DAYS_AGO);
}

async function fixture(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "happy-sync-binaries-test-"));
    cleanup.push(root);
    return root;
}

describe.skipIf(process.platform === "win32")("binary program housekeeping", () => {
    it("removes copies no installed binary uses and keeps the rest", async () => {
        const root = await fixture();
        const home = join(root, "home");
        const assets = join(home, "dist", "assets");
        const older = join(root, "older", "happy-agent");
        const current = join(root, "current", "happy-agent");
        const removed = join(root, "removed", "happy-agent");
        for (const executable of [older, current, removed]) {
            await mkdir(join(executable, ".."), { recursive: true });
            await writeFile(executable, executable);
        }
        await syncBinaryAssets(home, ["claude-old"], older);
        await syncBinaryAssets(home, ["claude-gone"], removed);
        await rm(join(root, "removed"), { recursive: true });

        await folder(join(assets, "claude-old"), true);
        await folder(join(assets, "claude-new"), true);
        await folder(join(assets, "claude-gone"), true);
        await folder(join(assets, "unclaimed-recent"), false);
        await folder(join(assets, "unclaimed-old"), true);

        await syncBinaryAssets(home, ["claude-new"], current);

        expect((await readdir(assets)).sort()).toEqual([
            "claude-new",
            "claude-old",
            "unclaimed-recent",
        ]);
        expect(await readdir(join(home, "dist", "in-use"))).toHaveLength(2);
    });

    it("forgets a binary replaced at the same path", async () => {
        const root = await fixture();
        const home = join(root, "home");
        const executable = join(root, "happy-agent");
        await writeFile(executable, "first build");
        await syncBinaryAssets(home, ["menu-bar-a"], executable);
        await folder(join(home, "dist", "assets", "menu-bar-a"), true);

        await writeFile(executable, "second, longer build");
        await syncBinaryAssets(home, ["menu-bar-b"], executable);

        expect(await readdir(join(home, "dist", "assets"))).toEqual([]);
    });
});
