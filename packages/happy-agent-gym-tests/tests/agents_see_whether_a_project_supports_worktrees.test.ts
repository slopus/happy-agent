import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { createAgentGym, type AgentGym, type GymTurn } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const execFile = promisify(execFileCallback);

const running = new Set<AgentGym>();
afterEach(async () => {
    await Promise.all([...running].map((gym) => gym.dispose()));
    running.clear();
});

async function harness() {
    const commands = new Map<string, { callId: string; turn: GymTurn }>();
    const gym = await createAgentGym({
        files: { "marker.txt": "a project fixture\n" },
        timeoutMs: 20_000,
        inference: (request) => {
            const command = commands.get(request.sessionId);
            if (
                command !== undefined &&
                JSON.stringify(request.messages).includes(command.callId)
            ) {
                commands.delete(request.sessionId);
                return command.turn;
            }
            return { content: [{ type: "text", text: "Settled." }] };
        },
    });
    running.add(gym);
    const bot = (await gym.client.createBot({ name: "Coordinator" })).bot;

    let callIndex = 0;
    /** Has the model call one tool, and returns the text the model is shown. */
    async function call(name: string, args: Record<string, unknown>): Promise<string> {
        const callId = `worktree_support_call_${++callIndex}`;
        commands.set(bot.agent.id, {
            callId,
            turn: { content: [{ type: "tool_call", name, arguments: args, callId }] },
        });
        await gym.send(`Please execute ${name}, request ${callId}.`, {
            sessionId: bot.agent.id,
            permissionMode: "auto",
        });
        const result = await gym.waitUntil(
            async () => gym.inference.toolResults().find((item) => item.callId === callId),
            `the ${name} result`,
        );
        return result.text;
    }

    async function register(path: string) {
        const { project } = await gym.client.registerProject({ path });
        return await gym.waitUntil(async () => {
            const { project: current } = await gym.client.getProject(project.id);
            if (current.initialization.status === "failed") {
                throw new Error(current.initialization.error ?? "The project failed to set up.");
            }
            return current.initialization.status === "ready" ? current : undefined;
        }, "the project to be ready");
    }

    /** The one row the model is shown for a project. */
    async function listedRow(projectId: string): Promise<string> {
        const row = (await call("list_projects", {}))
            .split("\n")
            .find((line) => line.includes(projectId));
        if (row === undefined) throw new Error("The project was not listed.");
        return row;
    }

    async function createWorkspace(projectId: string, name: string) {
        const reply = await call("create_workspace", { projectRef: projectId, name });
        const workspace = await gym.waitUntil(async () => {
            const { workspaces } = await gym.client.listWorkspaces({ projectId });
            const current = workspaces.find((candidate) => candidate.name === name);
            if (current?.initialization.status === "failed") {
                throw new Error(current.initialization.error ?? "The workspace failed to set up.");
            }
            return current?.initialization.status === "ready" ? current : undefined;
        }, `the workspace ${name} to be ready`);
        if (workspace.compute.type !== "host") throw new Error("The workspace has no host folder.");
        return { reply, kind: workspace.kind, path: workspace.compute.path };
    }

    return { gym, register, listedRow, createWorkspace, root: dirname(gym.workspacePath) };
}

async function folder(path: string): Promise<string> {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "fixture.txt"), "a project file\n");
    return path;
}

async function git(cwd: string, ...args: string[]): Promise<void> {
    await execFile("git", args, { cwd });
}

async function commitAll(cwd: string): Promise<void> {
    await git(cwd, "add", ".");
    await git(
        cwd,
        "-c",
        "user.email=gym@example.invalid",
        "-c",
        "user.name=Workspace Gym",
        "commit",
        "-m",
        "fixture",
    );
}

describe("agents see whether a project supports worktrees", () => {
    it("lists a project that gets worktrees as one that can create them", async () => {
        const { gym, register, listedRow, createWorkspace, root } = await harness();
        const repository = await folder(join(root, "repository"));
        await git(repository, "init", "--initial-branch=main");
        await commitAll(repository);
        const project = await register(repository);
        expect(project.worktreeSupport).toBe("supported");

        expect(await listedRow(project.id)).toContain("This project can create Git worktrees.");

        const workspace = await createWorkspace(project.id, "Worktree child");
        expect(workspace.reply).toContain("Kind: Git worktree");
        expect(workspace.kind).toBe("worktree");
        expect(existsSync(join(workspace.path, ".git"))).toBe(true);
        expect(gym.errors).toEqual([]);
    }, 120_000);

    it.each([
        {
            title: "a Git repository with no commits",
            reason: "This repository has no commits yet.",
            prepare: async (root: string) => {
                const repository = await folder(join(root, "unborn"));
                await git(repository, "init", "--initial-branch=main");
                return repository;
            },
        },
        {
            title: "a folder inside a Git repository",
            reason: "This folder is inside a Git repository but is not its root.",
            prepare: async (root: string) => {
                const repository = await folder(join(root, "outer"));
                await git(repository, "init", "--initial-branch=main");
                const nested = await folder(join(repository, "nested"));
                await commitAll(repository);
                return nested;
            },
        },
        {
            title: "a folder without Git",
            reason: "This folder is not a Git repository.",
            prepare: async (root: string) => await folder(join(root, "plain")),
        },
    ])(
        "says before a workspace is created why $title gets a copied folder",
        async ({ reason, prepare }) => {
            const { gym, register, listedRow, createWorkspace, root } = await harness();
            const project = await register(await prepare(root));
            expect(project.worktreeSupport).toBe("unsupported");
            expect(project.worktreeUnsupportedReason).toBe(reason);

            expect(await listedRow(project.id)).toContain(
                `This project cannot create Git worktrees: ${reason}`,
            );

            const workspace = await createWorkspace(project.id, "Copied child");
            expect(workspace.reply).toContain("Kind: copied folder");
            expect(workspace.kind).toBe("copy");
            expect(existsSync(join(workspace.path, "fixture.txt"))).toBe(true);
            expect(existsSync(join(workspace.path, ".git"))).toBe(false);
            expect(gym.errors).toEqual([]);
        },
        120_000,
    );
});
