import { execFile as execFileCallback } from "node:child_process";
import { access, lstat, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";
import { Value } from "@sinclair/typebox/value";

import {
    cloneRemoteRepository,
    remoteUrlForSource,
    remoteUrlsMatch,
    type GitCloneExecFile,
} from "../../sources/git/cloneRemoteRepository.js";
import { projectRemoteSourceSchema } from "../../sources/projects/Project.js";
import { cleanupRoots, commitFile, createRepository, createRoot, git } from "./helpers.js";

const execFile = promisify(execFileCallback);
afterEach(cleanupRoots);

describe("cloneRemoteRepository", () => {
    it.each([
        "https://git.example.test/team/example.git",
        "ssh://git@git.example.test/team/example.git",
        "git@git.example.test:team/example.git",
        "git@gitee.com:youquinc/wandou-api.git",
    ])("accepts supported Git remotes through the project schema: %s", (url) => {
        const source = { kind: "git" as const, url };

        expect(Value.Check(projectRemoteSourceSchema, source)).toBe(true);
        expect(remoteUrlForSource(source)).toBe(url);
    });

    it.each([
        "file:///tmp/repository",
        "/tmp/repository",
        "ext::sh -c whoami",
        "ext::sh",
        "https://token:secret@git.example.test/team/example.git",
        "ssh://git:secret@git.example.test/team/example.git",
        "https://git.example.test/team/example.git?ref=main",
        "https://git.example.test/team/example.git#main",
        "git@git.example.test:team\\example.git",
    ])("rejects unsafe remote %j in the project schema and clone boundary", (url) => {
        const source = { kind: "git" as const, url };

        expect(Value.Check(projectRemoteSourceSchema, source)).toBe(false);
        expect(() => remoteUrlForSource(source)).toThrow(/Git remote URL/u);
    });

    it.each([
        ["git@git.example.test:team/example.git", "git@git.example.test:team/example.git"],
        [
            "ssh://git@GIT.EXAMPLE.TEST/team/example.git",
            "ssh://git@git.example.test/team/example.git",
        ],
    ])("proves the cloned origin still matches an SSH source", (actual, expected) => {
        expect(remoteUrlsMatch(actual, expected, "git")).toBe(true);
    });

    it("uses the machine's configured Git credential helper", async () => {
        const parent = await createRoot();
        const configPath = join(parent, "gitconfig");
        await writeFile(configPath, "[credential]\n    helper = fixture-helper\n");
        vi.stubEnv("GIT_CONFIG_GLOBAL", configPath);
        vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
        let helper: string | undefined;
        try {
            await expect(
                cloneRemoteRepository({
                    destination: join(parent, "clone"),
                    source: { kind: "github", repository: "example/private" },
                    execFile: async (_file, _args, options) => {
                        const result = await execFile(
                            "git",
                            ["config", "--get", "credential.helper"],
                            {
                                env: options.env,
                                encoding: "utf8",
                            },
                        );
                        helper = result.stdout.trim();
                        throw new Error("fixture clone stopped");
                    },
                }),
            ).rejects.toThrow("fixture clone stopped");
            expect(helper).toBe("fixture-helper");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("clones into staging, proves origin, and atomically installs the destination", async () => {
        const source = await createRepository();
        await commitFile(source, "README.md", "fixture\n");
        const parent = await createRoot();
        const destination = join(parent, "clone");
        const expectedRemote = "https://git.example.test/team/example.git";
        let invocation: readonly string[] | undefined;
        const execute: GitCloneExecFile = async (file, args, options) => {
            invocation = args;
            const staging = args[3];
            if (staging === undefined) throw new Error("Expected a staging destination.");
            const result = await execFile(file, ["clone", "--quiet", "--", source, staging], {
                encoding: "utf8",
                env: options.env,
                maxBuffer: options.maxBuffer,
                timeout: options.timeout,
            });
            await git(staging, ["remote", "set-url", "origin", expectedRemote]);
            return result;
        };

        await cloneRemoteRepository({
            destination,
            execFile: execute,
            gitIdentity: { email: "steve@example.test", name: "Steve Korshakov" },
            source: { kind: "git", url: expectedRemote },
        });

        expect(invocation?.slice(0, 3)).toEqual(["clone", "--", expectedRemote]);
        expect(invocation?.[3]).not.toBe(destination);
        await expect(access(join(destination, "README.md"))).resolves.toBeUndefined();
        expect(await git(destination, ["remote", "get-url", "origin"])).toBe(expectedRemote);
        expect(await readdir(join(parent, ".rig", "clones"))).toEqual([]);
    });

    it("clones without inventing a Git identity when none is configured", async () => {
        const source = await createRepository();
        await commitFile(source, "README.md", "fixture\n");
        const parent = await createRoot();
        const destination = join(parent, "clone");
        const expectedRemote = "https://git.example.test/team/anonymous.git";
        let environment: NodeJS.ProcessEnv | undefined;
        const execute: GitCloneExecFile = async (file, args, options) => {
            environment = options.env;
            const staging = args[3];
            if (staging === undefined) throw new Error("Expected a staging destination.");
            const result = await execFile(file, ["clone", "--quiet", "--", source, staging], {
                encoding: "utf8",
                env: options.env,
                maxBuffer: options.maxBuffer,
                timeout: options.timeout,
            });
            await git(staging, ["remote", "set-url", "origin", expectedRemote]);
            return result;
        };

        await cloneRemoteRepository({
            destination,
            execFile: execute,
            source: { kind: "git", url: expectedRemote },
        });

        expect(environment?.GIT_AUTHOR_NAME).toBeUndefined();
        expect(environment?.GIT_AUTHOR_EMAIL).toBeUndefined();
        expect(environment?.GIT_COMMITTER_NAME).toBeUndefined();
        expect(environment?.GIT_COMMITTER_EMAIL).toBeUndefined();
        await expect(access(join(destination, "README.md"))).resolves.toBeUndefined();
    });

    it("removes a partial staging clone after failure", async () => {
        const parent = await createRoot();
        const destination = join(parent, "clone");
        await expect(
            cloneRemoteRepository({
                destination,
                execFile: async (_file, args) => {
                    const staging = args[3];
                    if (staging === undefined) throw new Error("Expected staging.");
                    await execFile("git", ["init", "--quiet", staging]);
                    throw new Error("clone failed");
                },
                gitIdentity: { email: "steve@example.test", name: "Steve Korshakov" },
                source: { kind: "git", url: "https://git.example.test/team/example.git" },
            }),
        ).rejects.toThrow("clone failed");
        await expect(lstat(destination)).rejects.toThrow();
        expect(await readdir(join(parent, ".rig", "clones"))).toEqual([]);
    });

    it.each([".rig", ".rig/clones"])(
        "refuses a symlinked managed clone root at %s",
        async (path) => {
            const parent = await createRoot();
            const redirected = await createRoot();
            if (path.includes("/")) await mkdir(join(parent, ".rig"));
            await symlink(redirected, join(parent, path));

            await expect(
                cloneRemoteRepository({
                    destination: join(parent, "clone"),
                    execFile: async () => {
                        throw new Error("must not execute");
                    },
                    gitIdentity: { email: "steve@example.test", name: "Steve Korshakov" },
                    source: { kind: "git", url: "https://git.example.test/team/example.git" },
                }),
            ).rejects.toThrow(/symbolic link/u);
            expect(await readdir(redirected)).toEqual([]);
        },
    );

    it.each([
        "file:///tmp/repository",
        "/tmp/repository",
        "ext::sh -c whoami",
        "https://token:secret@git.example.test/team/example.git",
        "ssh://git:secret@git.example.test/team/example.git",
    ])("rejects unsafe remote %j", async (url) => {
        await expect(
            cloneRemoteRepository({
                destination: join(await createRoot(), "clone"),
                execFile: async () => {
                    throw new Error("must not execute");
                },
                gitIdentity: { email: "steve@example.test", name: "Steve Korshakov" },
                source: { kind: "git", url },
            }),
        ).rejects.toThrow(/Git remote URL/u);
    });
});
