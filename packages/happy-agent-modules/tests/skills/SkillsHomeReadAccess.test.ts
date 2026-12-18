import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHostCompute } from "@slopus/happy-agent-compute";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { SkillsModule } from "../../sources/skills/index.js";
import { scriptedComputeModule } from "../support/computeModule.js";
import { temporaryTestConfig } from "../support/configModule.js";

const ctx = createRootContext().named("skills-home-read-access-test");
const roots: string[] = [];

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function skill(folder: string, name: string): Promise<void> {
    await mkdir(join(folder, name), { recursive: true });
    await writeFile(
        join(folder, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\nBody.\n`,
    );
}

/**
 * A real file system with Windows' read rules, whatever the machine running the test, because
 * Windows is the platform that keeps a restricted agent out of its own home directory.
 */
async function skillsInHome() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "skills-home-")));
    roots.push(root);
    const home = join(root, "home");
    const cwd = join(root, "project");
    const installed = join(home, ".agents", "skills");
    const configured = join(home, "team-skills");
    const elsewhere = join(home, "private-skills");
    await mkdir(cwd, { recursive: true });
    await skill(installed, "alpha");
    await skill(configured, "bravo");
    await skill(elsewhere, "ghost");
    // A skill installed as a link to a folder that no skill root names.
    await symlink(join(elsewhere, "ghost"), join(installed, "linked"), "junction");
    const config = await temporaryTestConfig(
        `[skills]\ndirectories = ["${configured.replaceAll("\\", "/")}"]\n`,
        { environment: { HOME: home } },
    );
    const machine = createHostCompute({ ctx, cwd, home, platform: "win32" });
    // ComputeModule registers the machines it builds as this daemon's own; this one is built here.
    const compute = Object.assign(
        scriptedComputeModule(async () => machine as never),
        { fileSystemIdentity: () => "native" },
    );
    return new SkillsModule(compute, undefined, config);
}

describe("skills kept in the home directory", () => {
    it("are discovered although the restricted agent may not read its home", async () => {
        const module = await skillsInHome();
        const { skills } = await module.list(ctx, "agent");
        expect(skills.map((entry) => entry.name)).toEqual(["alpha", "bravo"]);
        await expect(module.slashCommands(ctx, "agent")).resolves.toMatchObject([
            { name: "alpha", kind: "skill" },
            { name: "bravo", kind: "skill" },
        ]);
    });

    it("can be read, not only listed", async () => {
        const module = await skillsInHome();
        await expect(module.read(ctx, "agent", { name: "bravo" })).resolves.toMatchObject({
            name: "bravo",
        });
    });

    it("do not open the rest of the home directory", async () => {
        const module = await skillsInHome();
        const { skills } = await module.list(ctx, "agent");
        expect(skills.map((entry) => entry.name)).not.toContain("ghost");
        expect(skills.map((entry) => entry.name)).not.toContain("linked");
        await expect(module.read(ctx, "agent", { name: "ghost" })).rejects.toThrow(
            'Unknown skill "ghost".',
        );
    });
});
