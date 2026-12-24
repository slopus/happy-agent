import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { withAgentPermissionMode, type AgentPermissionMode } from "@slopus/happy-agent-base";
import { createHostFileSystem } from "@slopus/happy-agent-compute";
import { createRootContext, withLogger } from "@steve.kite/stdlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkillsModule } from "../../sources/skills/index.js";
import { FakeCompute } from "../compute/support/FakeCompute.js";
import { scriptedComputeModule } from "../support/computeModule.js";
import { testConfigRootedAt } from "../support/configModule.js";

const agentId = "agent";
let root: string;

beforeEach(async () => {
    const scratch = resolve(import.meta.dirname, "../../../.context");
    await mkdir(scratch, { recursive: true });
    root = await realpath(await mkdtemp(join(scratch, "skills-windows-")));
});

afterEach(async () => {
    await rm(root, { force: true, recursive: true });
});

describe("skills on a machine whose home folder is private", () => {
    it.each(["auto", "read_only", "workspace_write", "full_access"] as const)(
        "lists and reads the machine's skills in %s",
        async (mode) => {
            const { ctx, module } = await windowsMachine(mode);

            const { skills } = await module.list(ctx, agentId);
            expect(skills.map((skill) => skill.name)).toEqual([
                "configured",
                "installed",
                "native",
            ]);
            for (const { name } of skills) {
                await expect(module.read(ctx, agentId, { name })).resolves.toMatchObject({
                    content: expect.stringContaining(`Use ${name}.`),
                });
            }
        },
    );

    it("does not let a repository name a private folder, and logs the refusal once", async () => {
        const { ctx, module, home, warnings } = await windowsMachine("auto");
        const secret = join(home, "private");
        await skill(secret, "secret");
        await write(
            join(home, "project", "happy.toml"),
            `[skills]\ndirectories = [${JSON.stringify(secret)}]\n`,
        );

        for (let turn = 0; turn < 2; turn += 1) {
            const { skills } = await module.list(ctx, agentId);
            expect(skills.map((entry) => entry.name)).not.toContain("secret");
        }
        await expect(module.read(ctx, agentId, { name: "secret" })).rejects.toThrow(
            /Unknown skill/u,
        );
        const refusals = warnings.filter(([message]) => String(message).includes("skill folder"));
        expect(refusals).toHaveLength(1);
        expect(refusals[0]?.[1]).toEqual({ root: secret });
    });
});

/** The real host filesystem under Windows' read rules, whatever this test runs on. */
async function windowsMachine(mode: AgentPermissionMode) {
    const home = join(root, "home");
    const cwd = join(home, "project");
    const extra = join(home, "extra-skills");
    await mkdir(join(cwd, ".git"), { recursive: true });
    const config = await testConfigRootedAt(
        home,
        `[skills]\ndirectories = [${JSON.stringify(extra)}]\n`,
    );
    await skill(join(home, ".agents", "skills"), "installed");
    await skill(extra, "configured");
    await skill(config.configuration.paths.skillsHome, "native");

    const machine = Object.assign(new FakeCompute(cwd), {
        fs: createHostFileSystem({ cwd, home, platform: "win32" }),
    });
    const compute = scriptedComputeModule(async () => machine);
    vi.spyOn(compute, "fileSystemIdentity").mockReturnValue("native-test");
    const warnings: unknown[][] = [];
    const logged = withLogger(createRootContext().named("skills-windows"), {
        trace: () => undefined,
        debug: () => undefined,
        fatal: () => undefined,
        error: () => undefined,
        info: () => undefined,
        warn: (_context, ...details) => void warnings.push(details),
    });
    const ctx = withAgentPermissionMode(logged, mode);
    return { ctx, home, warnings, module: new SkillsModule(compute, undefined, config) };
}

async function skill(folder: string, name: string): Promise<void> {
    await write(
        join(folder, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name}\n---\n\nUse ${name}.`,
    );
}

async function write(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
}
