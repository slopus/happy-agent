import { execFileSyncHidden } from "../../sources/utils/hiddenChildProcess.ts";
import { mkdtemp, mkdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
    ensureWindowsPrivateDirectory,
    ensurePrivateDirectory,
} from "../../scripts/ensureWindowsPrivateDirectory.ts";

const roots = [];
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "happy-private-cache-test-"));
    roots.push(root);
    return root;
}
afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("Windows embedded executable cache", () => {
    it("creates a private directory atomically and safely reuses it", async () => {
        const directory = join(await fixture(), "Кэш assets");
        ensureWindowsPrivateDirectory(directory);
        expect((await stat(directory)).isDirectory()).toBe(true);
        expect(() => ensureWindowsPrivateDirectory(directory)).not.toThrow();
    }, 30_000);

    it("rejects an existing cache writable by another account without repairing it silently", async () => {
        const directory = join(await fixture(), "unsafe");
        ensureWindowsPrivateDirectory(directory);
        execFileSyncHidden("icacls.exe", [directory, "/grant", "*S-1-1-0:(OI)(CI)M"], {
            windowsHide: true,
        });
        expect(() => ensureWindowsPrivateDirectory(directory)).toThrow("another account to modify");
        expect(() => ensureWindowsPrivateDirectory(directory)).toThrow("another account to modify");
    }, 30_000);

    it("accepts read-only access to the cache and removes outside grants from private state", async () => {
        const directory = join(await fixture(), "nested", "state");
        await ensurePrivateDirectory(directory);
        execFileSyncHidden("icacls.exe", [directory, "/grant", "*S-1-1-0:(OI)(CI)RX"]);
        ensureWindowsPrivateDirectory(directory);
        execFileSyncHidden("icacls.exe", [directory, "/grant", "*S-1-1-0:(OI)(CI)M"]);
        expect(() => ensureWindowsPrivateDirectory(directory)).toThrow("another account to modify");
        await ensurePrivateDirectory(directory);
        ensureWindowsPrivateDirectory(directory);
    });

    it("rejects a junction in place of the executable cache", async () => {
        const root = await fixture();
        const target = join(root, "target");
        const link = join(root, "assets");
        await mkdir(target);
        await symlink(target, link, "junction");
        expect(() => ensureWindowsPrivateDirectory(link)).toThrow("reparse point");
        await expect(ensurePrivateDirectory(link)).rejects.toThrow("reparse point");
    }, 30_000);
});
