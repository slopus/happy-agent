import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return {
        ...actual,
        readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], ...rest: never[]) => {
            reads.push(String(path));
            return actual.readFileSync(path, ...rest);
        }) as typeof actual.readFileSync,
    };
});

const { embeddedGroupIdentity, materializeEmbeddedFiles } =
    await import("../scripts/embeddedAssetRuntime.js");

const cleanup: string[] = [];
afterEach(async () => {
    vi.unstubAllEnvs();
    for (const path of cleanup.splice(0)) await rm(path, { force: true, recursive: true });
});

describe.skipIf(process.platform === "win32")("embedded asset runtime", () => {
    it("reads and hashes an embedded group once per process", async () => {
        // Spawning a sandboxed command resolves the supervisor executable and creating a provider
        // resolves the Claude executable. Rehashing either on every call blocked the daemon's
        // event loop for seconds, because the read and SHA-256 are synchronous.
        const root = await mkdtemp(join(tmpdir(), "happy-embedded-assets-test-"));
        cleanup.push(root);
        const source = join(root, "payload");
        await writeFile(source, "embedded executable bytes");
        vi.stubEnv("HAPPY_HOME_DIR", join(root, "home"));
        const files = [{ source, relativePath: "bin/payload", executable: true }];

        const first = materializeEmbeddedFiles("embedded-asset-test", files);
        const sourceReads = reads.filter((path) => path === source).length;
        const second = materializeEmbeddedFiles("embedded-asset-test", [...files]);

        expect(second).toBe(first);
        expect(reads.filter((path) => path === source)).toHaveLength(sourceReads);
    });

    it("still separates groups whose layout differs", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-embedded-assets-test-"));
        cleanup.push(root);
        const source = join(root, "payload");
        await writeFile(source, "embedded library bytes");
        vi.stubEnv("HAPPY_HOME_DIR", join(root, "home"));

        const library = materializeEmbeddedFiles("embedded-layout-test", [
            { source, relativePath: "lib/payload" },
        ]);
        const executable = materializeEmbeddedFiles("embedded-layout-test", [
            { source, relativePath: "lib/payload", executable: true },
        ]);
        const inline = materializeEmbeddedFiles("embedded-layout-test", [
            { contents: "generated module", relativePath: "lib/payload" },
        ]);

        expect(new Set([library, executable, inline]).size).toBe(3);
    });

    it("unpacks under the Happy home, not the temporary directory", async () => {
        // Other programs empty $TMPDIR while the agent runs (on a Mac, quitting some apps does),
        // and every spawn of an unpacked program then failed until the agent restarted.
        const root = await mkdtemp(join(tmpdir(), "happy-embedded-assets-test-"));
        cleanup.push(root);
        const source = join(root, "payload");
        await writeFile(source, "embedded tailcat bytes");
        vi.stubEnv("HAPPY_HOME_DIR", join(root, "home"));
        vi.stubEnv("TMPDIR", join(root, "tmp"));

        const group = materializeEmbeddedFiles("tailcat", [
            { source, relativePath: "tailcat", executable: true },
        ]);

        expect(group.startsWith(join(root, "home", "dist", "assets", "tailcat-"))).toBe(true);
        expect(await readdir(join(root, "home", "dist", "assets"))).toHaveLength(1);
        expect(
            embeddedGroupIdentity("tailcat", [
                { source, relativePath: "tailcat", executable: true },
            ]),
        ).toBe(basename(group));
    });

    it("unpacks a group again when its files were deleted", async () => {
        const root = await mkdtemp(join(tmpdir(), "happy-embedded-assets-test-"));
        cleanup.push(root);
        const source = join(root, "payload");
        await writeFile(source, "embedded supervisor bytes");
        vi.stubEnv("HAPPY_HOME_DIR", join(root, "home"));
        const files = [{ source, relativePath: "bin/supervisor", executable: true }];

        const first = materializeEmbeddedFiles("embedded-deleted-test", files);
        await rm(join(root, "home", "dist"), { recursive: true });
        const second = materializeEmbeddedFiles("embedded-deleted-test", files);

        expect(second).toBe(first);
        expect(readFileSync(join(second, "bin", "supervisor"), "utf8")).toBe(
            "embedded supervisor bytes",
        );
    });
});
