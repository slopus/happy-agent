import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { resolveSourceAdapters } from "../scripts/build-binary.js";
import { ensureWindowsPrivateDirectory } from "../scripts/ensureWindowsPrivateDirectory.js";

const blocked = vi.hoisted(() =>
    vi.fn(() => {
        throw Object.assign(new Error("EPERM: uv_spawn powershell.exe"), { code: "EPERM" });
    }),
);
vi.mock("node:child_process", async (original) => ({
    ...(await original<typeof import("node:child_process")>()),
    spawnSync: blocked,
}));

it("checks the executable cache without starting PowerShell even when the directory is missing", () => {
    // A nonexistent parent must fail closed without trying a child process, on any host.
    const path = join(import.meta.dirname, "missing-parent", "assets");
    expect(() => ensureWindowsPrivateDirectory(path)).toThrow();
    expect(blocked).not.toHaveBeenCalled();
});

it("bundles the daemon's private directory setup without PowerShell", () => {
    const agent = createRequire(import.meta.url);
    const path = realpathSync(
        join(dirname(agent.resolve("@slopus/happy-agent-compute")), "host/localAgentPaths.js"),
    );
    const adapter = resolveSourceAdapters({
        arch: "x64",
        platform: "win32",
        key: "win32-x64",
        bunTarget: "bun-windows-x64-baseline",
    }).get(path);
    const source = readFileSync(path, "utf8");
    const bundled = adapter?.adapt(source) ?? source;
    expect(bundled).not.toMatch(/powershell\.exe/i);
    expect(bundled).toContain("localAgentSocketPath");
    expect(adapter?.required).toBe(true);
});
