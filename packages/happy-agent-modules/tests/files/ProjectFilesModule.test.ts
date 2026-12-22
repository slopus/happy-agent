import {
    mkdir,
    mkdtemp,
    readFile,
    realpath,
    rename,
    rm,
    stat,
    symlink,
    unlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHash } from "node:crypto";
import { Value } from "@sinclair/typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GitRevisionFileTooLargeError, type GitModule } from "../../sources/git/index.js";
import {
    fileRevisionQuerySchema,
    projectFilesEventSchema,
    ProjectFileError,
    ProjectFilesModule,
    type ProjectFilesEvent,
    type ProjectFileRoot,
} from "../../sources/files/index.js";
import type { ProjectsModule } from "../../sources/projects/index.js";
import { RunnersModule } from "../../sources/runners/index.js";
import type { WorkspacesModule } from "../../sources/workspaces/index.js";
import { temporaryTestConfig } from "../support/configModule.js";

let directory: string;
let files: ProjectFilesModule;
let invalidateGit: ReturnType<typeof vi.fn>;
let markGitChanged: ReturnType<typeof vi.fn>;
let readGitFileAtRevision: ReturnType<typeof vi.fn>;
let root: ProjectFileRoot;
let runners: RunnersModule;

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "happy-agent-files-"));
    invalidateGit = vi.fn();
    markGitChanged = vi.fn();
    readGitFileAtRevision = vi.fn();
    runners = new RunnersModule(await temporaryTestConfig());
    files = new ProjectFilesModule(
        {} as ProjectsModule,
        {} as WorkspacesModule,
        {
            invalidate: invalidateGit,
            markChanged: markGitChanged,
            readFileAtRevision: readGitFileAtRevision,
        } as unknown as GitModule,
        runners,
    );
    root = { projectId: "project-1", root: await realpath(directory) };
});

afterEach(async () => {
    await files.close();
    await runners.close();
    await rm(directory, { force: true, recursive: true });
});

describe("ProjectFilesModule writes", () => {
    it("creates a missing file only when the expected hash is null", async () => {
        const created = await files.write(root, write("new file", null));

        expect(created.hash).toBe(hash("new file"));
        await expect(readFile(join(directory, "note.txt"), "utf8")).resolves.toBe("new file");
        expect(invalidateGit).toHaveBeenCalledWith(root.root);
        expect(markGitChanged).toHaveBeenCalledWith({
            path: root.root,
            projectId: root.projectId,
        });
    });

    it("reports only the committed name of an atomic write and keeps unrelated .tmp files visible", async () => {
        const reported: string[] = [];
        files.onEvent((_ctx, event) => {
            reported.push(...(event.paths ?? []));
        });
        await files.tree(root, { path: "" });
        await files.write(root, write("committed", null));
        await vi.waitFor(() => expect(reported).toContain("note.txt"));
        // Force the same watched-folder comparison that can follow a delayed rename event.
        await files.tree(root, { path: "" });
        const outside = "note.txt.00000000-0000-4000-8000-000000000000.tmp";
        await writeFile(join(directory, outside), "ordinary file");
        await files.tree(root, { path: "" });
        await vi.waitFor(() => expect(reported).toContain(outside));
        expect([...new Set(reported)].sort()).toEqual(["note.txt", outside]);
    });

    it("emits a validated, frozen file-change event after a successful write", async () => {
        const events: ProjectFilesEvent[] = [];
        const unsubscribe = files.onEvent((_ctx, event) => {
            events.push(event);
        });

        await files.write(root, write("new file", null));
        await vi.waitFor(() => expect(events).toHaveLength(1));

        expect(Value.Check(projectFilesEventSchema, events[0])).toBe(true);
        expect(events[0]).toMatchObject({
            paths: ["note.txt"],
            type: "files_changed",
            workspaceId: root.projectId,
        });
        expect(Object.isFrozen(events[0])).toBe(true);
        expect(Object.isFrozen(events[0]?.paths)).toBe(true);
        unsubscribe();
    });

    it("reports one outside change to each rendered file, new or long open, while other watches come and go", async () => {
        const earlier = Array.from({ length: 10 }, (_, index) => `earlier-${String(index)}.txt`);
        const later = Array.from({ length: 10 }, (_, index) => `later-${String(index)}.txt`);
        for (const name of [...earlier, ...later]) {
            await writeFile(join(directory, name), "before", "utf8");
        }
        const events: ProjectFilesEvent[] = [];
        files.onEvent((_ctx, event) => {
            events.push(event);
        });
        for (const name of earlier) await files.read(root, { path: name });

        // Other directory watches in this process opening and closing, as a busy daemon's do.
        // On macOS each one restarts the stream every directory watch in the process shares.
        const churnRoot = await mkdtemp(join(tmpdir(), "happy-agent-files-churn-"));
        let churning = true;
        const churn = (async () => {
            for (let index = 0; churning; index += 1) {
                const other = join(churnRoot, String(index));
                await mkdir(other);
                let watcher: FSWatcher | undefined;
                try {
                    watcher = watch(other, { persistent: false }, () => undefined);
                    await new Promise((resolve) => setTimeout(resolve, 1));
                } finally {
                    watcher?.close();
                }
            }
        })();
        try {
            for (const name of later) await files.read(root, { path: name });
            for (const name of earlier) await writeFile(join(directory, name), "after", "utf8");
            // Same size, with the modification time put back, as cp -p or rsync -t leave a file.
            for (const name of later) {
                const path = join(directory, name);
                const { atime, mtime } = await stat(path);
                await writeFile(path, "BEFORE", "utf8");
                await utimes(path, atime, mtime);
            }
            await vi.waitFor(() => {
                const reported = new Set(events.flatMap((event) => event.paths ?? []));
                expect([...earlier, ...later].filter((name) => !reported.has(name))).toEqual([]);
            });
        } finally {
            churning = false;
            await churn;
            await rm(churnRoot, { force: true, recursive: true });
        }
    });

    it("reports a rendered file replaced by a rename, and its next change", async () => {
        await writeFile(join(directory, "note.txt"), "before", "utf8");
        const events: ProjectFilesEvent[] = [];
        files.onEvent((_ctx, event) => {
            events.push(event);
        });
        await files.read(root, { path: "note.txt" });

        // An editor saving atomically: the name now belongs to a new file.
        await writeFile(join(directory, "note.txt.tmp"), "replaced", "utf8");
        await rename(join(directory, "note.txt.tmp"), join(directory, "note.txt"));
        await vi.waitFor(() =>
            expect(events.some((event) => event.paths?.includes("note.txt"))).toBe(true),
        );
        events.length = 0;
        await writeFile(join(directory, "note.txt"), "edited", "utf8");
        await vi.waitFor(() =>
            expect(events.some((event) => event.paths?.includes("note.txt"))).toBe(true),
        );
    });

    it("stops watching a rendered file whose folder is swapped for a link out of the root", async () => {
        const outside = await mkdtemp(join(tmpdir(), "happy-agent-files-outside-"));
        try {
            await mkdir(join(directory, "docs"));
            await writeFile(join(directory, "docs", "note.txt"), "before", "utf8");
            await writeFile(join(outside, "note.txt"), "outside", "utf8");
            const events: ProjectFilesEvent[] = [];
            files.onEvent((_ctx, event) => {
                events.push(event);
            });
            await files.read(root, { path: "docs/note.txt" });

            // The folder moves and a link elsewhere takes its name. The watch went with the
            // file, so replacing it reports its old name, which must not be watched through the link.
            await rename(join(directory, "docs"), join(directory, "docs-moved"));
            await symlink(outside, join(directory, "docs"));
            await writeFile(join(directory, "docs-moved", "note.tmp"), "replaced", "utf8");
            await rename(
                join(directory, "docs-moved", "note.tmp"),
                join(directory, "docs-moved", "note.txt"),
            );
            await vi.waitFor(() =>
                expect(events.some((event) => event.paths?.includes("docs/note.txt"))).toBe(true),
            );
            await new Promise((resolve) => setTimeout(resolve, 400));
            events.length = 0;
            await writeFile(join(outside, "note.txt"), "changed outside", "utf8");
            await new Promise((resolve) => setTimeout(resolve, 400));
            expect(events.some((event) => event.paths?.includes("docs/note.txt"))).toBe(false);
        } finally {
            await rm(outside, { force: true, recursive: true });
        }
    });

    it("emits an exact path when a rendered file changes outside the module", async () => {
        await writeFile(join(directory, "note.txt"), "before", "utf8");
        const events: ProjectFilesEvent[] = [];
        files.onEvent((_ctx, event) => {
            events.push(event);
        });
        await files.read(root, { path: "note.txt" });

        await writeFile(join(directory, "note.txt"), "after", "utf8");

        await vi.waitFor(() =>
            expect(events.some((event) => event.paths?.includes("note.txt"))).toBe(true),
        );
    });

    it("creates missing parent directories beneath the confined root", async () => {
        const created = await files.write(root, {
            content: Buffer.from("nested file").toString("base64"),
            expectedHash: null,
            path: "generated/deep/note.txt",
        });

        expect(created.hash).toBe(hash("nested file"));
        await expect(readFile(join(directory, "generated/deep/note.txt"), "utf8")).resolves.toBe(
            "nested file",
        );
    });

    it("updates a file when its expected hash is current", async () => {
        const created = await files.write(root, write("before", null));
        const updated = await files.write(root, write("after", created.hash));

        expect(updated.hash).toBe(hash("after"));
        await expect(readFile(join(directory, "note.txt"), "utf8")).resolves.toBe("after");
    });

    it("reports the authoritative hash when a create races an existing file", async () => {
        const created = await files.write(root, write("before", null));
        invalidateGit.mockClear();
        markGitChanged.mockClear();

        await expect(files.write(root, write("after", null))).rejects.toMatchObject({
            code: "conflict",
            currentHash: created.hash,
            status: 409,
        } satisfies Partial<ProjectFileError>);
        expect(invalidateGit).not.toHaveBeenCalled();
        expect(markGitChanged).not.toHaveBeenCalled();
    });

    it("reports the authoritative hash when a write is stale", async () => {
        const created = await files.write(root, write("before", null));
        const updated = await files.write(root, write("current", created.hash));

        await expect(files.write(root, write("stale", created.hash))).rejects.toMatchObject({
            code: "conflict",
            currentHash: updated.hash,
            status: 409,
        } satisfies Partial<ProjectFileError>);
    });

    it("reports null when the expected file was deleted", async () => {
        const created = await files.write(root, write("before", null));
        await unlink(join(directory, "note.txt"));

        await expect(files.write(root, write("after", created.hash))).rejects.toMatchObject({
            code: "conflict",
            currentHash: null,
            status: 409,
        } satisfies Partial<ProjectFileError>);
    });

    it("serializes concurrent writes so the loser receives the winner's hash", async () => {
        const created = await files.write(root, write("before", null));
        const results = await Promise.allSettled([
            files.write(root, write("left", created.hash)),
            files.write(root, write("right", created.hash)),
        ]);
        const winner = results.find(
            (result): result is PromiseFulfilledResult<{ readonly hash: string }> =>
                result.status === "fulfilled",
        );
        const loser = results.find(
            (result): result is PromiseRejectedResult => result.status === "rejected",
        );

        expect(winner).toBeDefined();
        if (winner === undefined) throw new Error("One compare-and-swap write must succeed.");
        expect(loser?.reason).toMatchObject({
            code: "conflict",
            currentHash: winner.value.hash,
            status: 409,
        } satisfies Partial<ProjectFileError>);
        await expect(readFile(join(directory, "note.txt"), "utf8")).resolves.toBe(
            winner.value.hash === hash("left") ? "left" : "right",
        );
    });
});

describe("ProjectFilesModule client access", () => {
    it("treats paths protected from model writes as ordinary client files", async () => {
        await mkdir(join(directory, ".git"));
        await writeFile(join(directory, ".git", "config"), "[core]\n", "utf8");
        await writeFile(join(directory, "AGENTS.md"), "Current instructions.\n", "utf8");
        await writeFile(join(directory, "AGENTS_SECURITY.md"), "Security instructions.\n", "utf8");
        readGitFileAtRevision.mockResolvedValue({
            content: Buffer.from("Historical instructions.\n", "utf8"),
            found: true,
        });

        const rootTree = await files.tree(root, { limit: 50 });
        const gitTree = await files.tree(root, { limit: 50, path: ".git" });
        const current = await files.read(root, { path: "AGENTS.md" });
        const security = await files.read(root, { path: "AGENTS_SECURITY.md" });
        const historical = await files.readRevision(root, {
            path: "AGENTS.md",
            revision: "HEAD~1",
        });
        await files.write(root, {
            content: Buffer.from("Updated by the client.\n", "utf8").toString("base64"),
            expectedHash: current.hash,
            path: "AGENTS.md",
        });

        expect(rootTree.entries.map((entry) => entry.name)).toEqual(
            expect.arrayContaining([".git", "AGENTS.md", "AGENTS_SECURITY.md"]),
        );
        expect(gitTree.entries.map((entry) => entry.name)).toContain("config");
        expect(Buffer.from(current.content, "base64").toString("utf8")).toBe(
            "Current instructions.\n",
        );
        expect(Buffer.from(security.content, "base64").toString("utf8")).toBe(
            "Security instructions.\n",
        );
        expect(Buffer.from(historical.content ?? "", "base64").toString("utf8")).toBe(
            "Historical instructions.\n",
        );
        await expect(readFile(join(directory, "AGENTS.md"), "utf8")).resolves.toBe(
            "Updated by the client.\n",
        );
    });
});

describe("ProjectFilesModule bounded viewer reads", () => {
    it("reads exact binary and empty bytes at the bound without changing the HTTP read limit", async () => {
        await writeFile(join(directory, "binary.bin"), Buffer.alloc(512 * 1024, 255));
        await writeFile(join(directory, "empty.txt"), "");
        const binary = await files.read(root, { path: "binary.bin" }, 512 * 1024);
        expect(Buffer.from(binary.content, "base64")).toEqual(Buffer.alloc(512 * 1024, 255));
        expect(await files.read(root, { path: join(root.root, "empty.txt") }, 512 * 1024)).toEqual({
            content: "",
            hash: hash(""),
        });
        await writeFile(join(directory, "binary.bin"), Buffer.alloc(512 * 1024 + 1));
        await expect(files.read(root, { path: "binary.bin" }, 512 * 1024)).rejects.toMatchObject({
            code: "too_large",
        });
        expect(
            Buffer.from((await files.read(root, { path: "binary.bin" })).content, "base64"),
        ).toHaveLength(512 * 1024 + 1);
    });

    it("refuses traversal, outside absolute paths, symlink escapes and non-files", async () => {
        await mkdir(join(directory, "selected"));
        await writeFile(join(directory, "outside.txt"), "private");
        await symlink(join(root.root, "outside.txt"), join(directory, "selected", "escape"));
        const selected = { ...root, root: join(root.root, "selected") };
        for (const path of ["../outside.txt", "a/../outside.txt", "bad\u0000path", "bad\\path"]) {
            await expect(files.read(selected, { path }, 100)).rejects.toMatchObject({
                code: "invalid",
            });
        }
        for (const path of [join(root.root, "outside.txt"), "escape"]) {
            await expect(files.read(selected, { path }, 100)).rejects.toMatchObject({
                code: "forbidden",
            });
        }
        await expect(files.read(root, { path: "selected" }, 100)).rejects.toMatchObject({
            code: "invalid",
        });
        await expect(files.read(root, { path: "absent" }, 100)).rejects.toMatchObject({
            code: "missing",
        });
    });

    it("preserves revision absence, size errors and operational failure as different outcomes", async () => {
        const query = { path: "note.txt", revision: "a".repeat(40) };
        readGitFileAtRevision.mockResolvedValueOnce({ found: true, content: Buffer.alloc(0) });
        expect(await files.readRevision(root, query, { maximumBytes: 100, strict: true })).toEqual({
            content: "",
            hash: hash(""),
        });
        expect(readGitFileAtRevision).toHaveBeenLastCalledWith({
            maximumBytes: 100,
            path: root.root,
            relativePath: query.path,
            revision: query.revision,
        });
        readGitFileAtRevision.mockResolvedValueOnce({ found: false });
        expect(await files.readRevision(root, query, { maximumBytes: 100, strict: true })).toEqual({
            content: null,
            hash: null,
        });
        readGitFileAtRevision.mockRejectedValueOnce(new GitRevisionFileTooLargeError());
        await expect(
            files.readRevision(root, query, { maximumBytes: 100, strict: true }),
        ).rejects.toMatchObject({
            code: "too_large",
        });
        readGitFileAtRevision.mockRejectedValueOnce(new Error("Git is broken"));
        await expect(
            files.readRevision(root, query, { maximumBytes: 100, strict: true }),
        ).rejects.toThrow("Git is broken");
        readGitFileAtRevision.mockRejectedValueOnce(new GitRevisionFileTooLargeError());
        expect(await files.readRevision(root, query)).toEqual({ content: null, hash: null });
        readGitFileAtRevision.mockRejectedValueOnce(new Error("Git is broken"));
        expect(await files.readRevision(root, query)).toEqual({ content: null, hash: null });
    });
});

describe("ProjectFilesModule revision queries", () => {
    it("accepts Git commit-ish selectors without accepting options or whitespace", () => {
        expect(Value.Check(fileRevisionQuerySchema, { path: "note.txt", revision: "HEAD~1" })).toBe(
            true,
        );
        expect(
            Value.Check(fileRevisionQuerySchema, {
                path: "note.txt",
                revision: "main^{commit}",
            }),
        ).toBe(true);
        expect(Value.Check(fileRevisionQuerySchema, { path: "note.txt", revision: "--help" })).toBe(
            false,
        );
        expect(Value.Check(fileRevisionQuerySchema, { path: "note.txt", revision: "HEAD 1" })).toBe(
            false,
        );
    });
});

function write(content: string, expectedHash: string | null) {
    return {
        content: Buffer.from(content, "utf8").toString("base64"),
        expectedHash,
        path: "note.txt",
    };
}

function hash(content: string): string {
    return createHash("sha256").update(content).digest("hex");
}
