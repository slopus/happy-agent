import { mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    GIT_RECONCILE_STALE_AFTER_MS,
    GitStateTracker,
    gitReferenceChangeAffectsSnapshot,
    type GitStateTrackerOwner,
} from "../../sources/git/impl/GitStateTracker.js";
import {
    scanGitRunnerFromCommandRunner,
    type ScanGitRunner,
    type ScanGitResult,
} from "../../sources/git/runScanGit.js";
import type {
    GitChangeSnapshot,
    GitChangeState,
    GitTrackedEntity,
} from "../../sources/git/types.js";
import {
    WorkingTreeWatcher,
    type WorkingTreeObserver,
} from "../../sources/git/impl/WorkingTreeWatcher.js";
import { cleanupRoots, commitFile, createRepository, gitRunner, setOriginMain } from "./helpers.js";

const HEAD = "a".repeat(40);
const entity: GitTrackedEntity = { path: "/missing/repository", projectId: "project-1" };

afterEach(async () => {
    vi.useRealTimers();
    await cleanupRoots();
});

describe("GitStateTracker scheduling", () => {
    it("ignores Git internal churn already covered by dedicated metadata watchers", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        try {
            await startTracking(tracker);
            for (const path of [
                ".git/objects/pack/tmp_pack",
                ".git/index.lock",
                ".git\\logs\\HEAD",
            ]) {
                tracker.markWorktreeChanged(entity, path);
                await vi.advanceTimersByTimeAsync(150);
                await settlePromises();
            }
            expect(scan.pathStatusReads).toBe(0);
            expect(scan.fullStatusReads).toBe(1);
            // Ordinary nested source paths still reach Git's authoritative status check.
            scan.pathStatusDirty = true;
            tracker.markWorktreeChanged(entity, "src/file.ts");
            await vi.advanceTimersByTimeAsync(150);
            await settlePromises();
            expect(scan.fullStatusReads).toBe(2);
        } finally {
            tracker.dispose();
        }
    });

    it("uses one stale deadline without treating subscription renewal as dirtiness", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());

        await startTracking(tracker);
        expect(scan.fullStatusReads).toBe(1);

        tracker.replace([entity]);
        await vi.advanceTimersByTimeAsync(GIT_RECONCILE_STALE_AFTER_MS - 1);
        await settlePromises();
        expect(scan.fullStatusReads).toBe(1);

        await vi.advanceTimersByTimeAsync(1);
        await settlePromises();
        expect(scan.fullStatusReads).toBe(2);
        tracker.dispose();
    });

    it("drops worktree paths when scoped status reports no visible change", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());

        await startTracking(tracker);
        tracker.markWorktreeChanged(entity, "dist/generated.js");
        await vi.advanceTimersByTimeAsync(150);
        await settlePromises();
        expect(scan.pathStatusReads).toBe(1);
        expect(scan.fullStatusReads).toBe(1);

        scan.pathStatusDirty = true;
        tracker.markWorktreeChanged(entity, "src/tracked.ts");
        await vi.advanceTimersByTimeAsync(150);
        await settlePromises();
        expect(scan.pathStatusReads).toBe(2);
        expect(scan.fullStatusReads).toBe(2);
        tracker.dispose();
    });

    it("uses real Git ignore rules to suppress generated-file churn", async () => {
        const repository = await createRepository();
        const head = await commitFile(repository, ".gitignore", "dist/\n");
        await setOriginMain(repository, head);
        await mkdir(join(repository, "dist"));
        await writeFile(join(repository, "dist", "generated.js"), "generated\n");
        let fullStatusReads = 0;
        let pathStatusReads = 0;
        let activeCommands = 0;
        const scan = scanGitRunnerFromCommandRunner({
            async run(cwd, args, options) {
                if (args[0] === "status") {
                    if (args.includes("--branch")) fullStatusReads += 1;
                    else pathStatusReads += 1;
                }
                activeCommands += 1;
                try {
                    return await gitRunner.run(cwd, ["--no-optional-locks", ...args], options);
                } finally {
                    activeCommands -= 1;
                }
            },
        });
        const tracker = new GitStateTracker(createRootContext(), scan, owner());
        const watched = { path: repository, projectId: "project-ignored" };

        tracker.watch(watched);
        await waitFor(() => tracker.snapshot(watched) !== undefined);
        // Arming a Windows watcher can deliver a pending ref-directory event and queue one
        // more reconciliation. Measure generated-file churn only after initial work settles.
        await waitForSettled(
            () => activeCommands === 0,
            () => fullStatusReads,
            300,
        );
        const scansBeforeChurn = fullStatusReads;
        const pathsBeforeChurn = pathStatusReads;
        await writeFile(join(repository, "dist", "generated.js"), "generated again\n");
        tracker.markWorktreeChanged(watched, "dist/generated.js");
        await waitFor(() => pathStatusReads > pathsBeforeChurn);
        await waitForNoChange(() => fullStatusReads, 300);

        expect(fullStatusReads).toBe(scansBeforeChurn);
        tracker.dispose();
    });

    it("asks Git about churn in an ignored file once, not on every write", async () => {
        const repository = await createRepository();
        const head = await commitFile(repository, ".gitignore", "*.log\nstorage/cache/\n");
        await setOriginMain(repository, head);
        await mkdir(join(repository, "storage", "cache"), { recursive: true });
        let pathStatusReads = 0;
        const pathStatusQuestions: string[] = [];
        let activeCommands = 0;
        const scan = scanGitRunnerFromCommandRunner({
            async run(cwd, args, options) {
                if (args[0] === "status" && !args.includes("--branch")) {
                    pathStatusReads += 1;
                    pathStatusQuestions.push(args.slice(args.indexOf("--") + 1).join(" "));
                }
                activeCommands += 1;
                try {
                    return await gitRunner.run(cwd, ["--no-optional-locks", ...args], options);
                } finally {
                    activeCommands -= 1;
                }
            },
        });
        const tracker = new GitStateTracker(createRootContext(), scan, owner());
        const watched = { path: repository, projectId: "project-ignored-churn" };
        try {
            tracker.watch(watched);
            await waitFor(() => tracker.snapshot(watched) !== undefined);
            await waitForSettled(
                () => activeCommands === 0,
                () => pathStatusReads,
                300,
            );
            const before = pathStatusReads;

            // A server log and a cache directory written to continuously while nobody works.
            for (let write = 0; write < 10; write += 1) {
                await writeFile(join(repository, "server.log"), `line ${write}\n`, { flag: "a" });
                await writeFile(join(repository, "storage", "cache", `entry-${write}`), "cached");
                tracker.markWorktreeChanged(watched, "server.log");
                tracker.markWorktreeChanged(watched, `storage/cache/entry-${write}`);
                await new Promise((resolve) => setTimeout(resolve, 200));
                await waitFor(() => activeCommands === 0);
            }
            expect(pathStatusQuestions.slice(before)).toHaveLength(1);

            // Changed ignore rules are asked about again.
            tracker.markWorktreeChanged(watched, ".gitignore");
            tracker.markWorktreeChanged(watched, "server.log");
            await waitFor(() => pathStatusReads > before + 1);
        } finally {
            tracker.dispose();
        }
    }, 20_000);

    it("remembers ignored paths for a project folder inside a larger repository", async () => {
        const repository = await createRepository();
        await mkdir(join(repository, "site"));
        const head = await commitFile(repository, "site/.gitignore", "*.log\n");
        await setOriginMain(repository, head);
        const folder = join(repository, "site");
        let pathStatusReads = 0;
        let activeCommands = 0;
        const scan = scanGitRunnerFromCommandRunner({
            async run(cwd, args, options) {
                if (args[0] === "status" && !args.includes("--branch")) pathStatusReads += 1;
                activeCommands += 1;
                try {
                    return await gitRunner.run(cwd, ["--no-optional-locks", ...args], options);
                } finally {
                    activeCommands -= 1;
                }
            },
        });
        const tracker = new GitStateTracker(createRootContext(), scan, owner());
        const watched = { path: folder, projectId: "project-subfolder" };
        try {
            tracker.watch(watched);
            await waitFor(() => tracker.snapshot(watched) !== undefined);
            await waitForSettled(
                () => activeCommands === 0,
                () => pathStatusReads,
                300,
            );
            const before = pathStatusReads;
            // Long enough to outlast the wait for a path Git merely saw nothing in.
            for (let write = 0; write < 12; write += 1) {
                await writeFile(join(folder, "server.log"), `line ${write}\n`, { flag: "a" });
                tracker.markWorktreeChanged(watched, "server.log");
                await new Promise((resolve) => setTimeout(resolve, 200));
                await waitFor(() => activeCommands === 0);
            }
            expect(pathStatusReads - before).toBe(1);
        } finally {
            tracker.dispose();
        }
    }, 20_000);

    it("waits out a path Git keeps seeing nothing in without delaying other paths", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        scan.pathStatus = (paths) =>
            paths.includes("src/edited.ts")
                ? "1 .M N... 100644 100644 100644 a a src/edited.ts\0"
                : "";
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        try {
            await startTracking(tracker);
            // A tool rewrites one tracked file with identical contents ten times a second.
            for (let tick = 0; tick < 600; tick += 1) {
                tracker.markWorktreeChanged(entity, "src/rewritten.ts");
                await advance(100);
            }
            // One question per doubling wait (1, 2, 4, 8, 16, then 30 seconds), not one per write.
            expect(scan.pathStatusReads).toBeLessThanOrEqual(8);

            const reads = scan.pathStatusReads;
            const scans = scan.fullStatusReads;
            tracker.markWorktreeChanged(entity, "src/edited.ts");
            await advance(150);
            expect(scan.pathStatusReads).toBe(reads + 1);
            expect(scan.fullStatusReads).toBe(scans + 1);
        } finally {
            tracker.dispose();
        }
    });

    it("remembers a directory Git reports ignored for every path inside it", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        scan.pathStatus = (paths) =>
            paths.some((path) => path.startsWith("vendor/")) ? "! vendor/\0" : "";
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        try {
            await startTracking(tracker);
            tracker.markWorktreeChanged(entity, "vendor/a/b.php");
            await advance(150);
            expect(scan.pathStatusReads).toBe(1);
            for (let index = 0; index < 50; index += 1) {
                tracker.markWorktreeChanged(entity, `vendor/package-${index}/file.php`);
                tracker.markWorktreeChanged(entity, "vendor");
                await advance(150);
            }
            expect(scan.pathStatusReads).toBe(1);

            // The memory is bounded in time, so rules changed outside the tree are relearned.
            for (let minute = 0; minute < 10; minute += 1) {
                tracker.watch(entity);
                await advance(60_000);
            }
            tracker.markWorktreeChanged(entity, "vendor/a/b.php");
            await advance(1_000);
            expect(scan.pathStatusReads).toBe(2);
        } finally {
            tracker.dispose();
        }
    });

    it("backs idle reconciliation off and checks only status while nothing changed", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        try {
            await startTracking(tracker);
            expect(scan.fullStatusReads).toBe(1);
            expect(scan.diffReads).toBe(1);

            // The first stale deadline only proves nothing moved: status, and no diff.
            await advance(GIT_RECONCILE_STALE_AFTER_MS);
            expect(scan.fullStatusReads).toBe(2);
            expect(scan.diffReads).toBe(1);

            // Each unchanged check doubles the wait before the next one.
            await advance(GIT_RECONCILE_STALE_AFTER_MS);
            expect(scan.fullStatusReads).toBe(2);
            await advance(GIT_RECONCILE_STALE_AFTER_MS);
            expect(scan.fullStatusReads).toBe(3);
            expect(scan.diffReads).toBe(1);

            // A moved working tree is rescanned in full and restores the short interval.
            scan.statusEntries = ["? src/new.ts"];
            await advance(4 * GIT_RECONCILE_STALE_AFTER_MS);
            await settleIo(() => tracker.snapshot(entity)?.changedFiles === 1);
            expect(scan.diffReads).toBe(2);
            expect(scan.fullStatusReads).toBe(5);
            await advance(GIT_RECONCILE_STALE_AFTER_MS);
            expect(scan.fullStatusReads).toBe(6);
            expect(scan.diffReads).toBe(2);
        } finally {
            tracker.dispose();
        }
    });

    it("checks promptly and cheaply when the working-tree watch goes live", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        let observer: WorkingTreeObserver | undefined;
        const tree = {
            dispose: () => undefined,
            watch: (_root: string, watching: WorkingTreeObserver) => {
                observer = watching;
                return () => undefined;
            },
        } as unknown as WorkingTreeWatcher;
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner(), tree);
        try {
            await startTracking(tracker);
            expect(scan.fullStatusReads).toBe(1);

            // Anything between the first scan and the watch going live produced no event.
            observer?.onWatching?.(true);
            await advance(1);
            expect(scan.fullStatusReads).toBe(2);
            expect(scan.diffReads).toBe(1);

            // Once watched, the stale deadline relaxes to the watched interval.
            await advance(GIT_RECONCILE_STALE_AFTER_MS);
            expect(scan.fullStatusReads).toBe(2);
        } finally {
            tracker.dispose();
        }
    });

    it("watches only the entries of a folder that is not a repository until Git appears", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        scan.repository = false;
        const treeRoots: string[] = [];
        const tree = {
            dispose: () => undefined,
            watch: (root: string) => {
                treeRoots.push(root);
                return () => undefined;
            },
        } as unknown as WorkingTreeWatcher;
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner(), tree);
        try {
            await startTracking(tracker);
            // A scratch folder full of caches must not cost a kernel watch per directory.
            expect(treeRoots).toEqual([]);

            scan.repository = true;
            tracker.markChanged(entity);
            await advance(150);
            await advance(0);
            expect(treeRoots).toEqual([entity.path]);

            // Further scans keep the one working-tree watch.
            tracker.markChanged(entity);
            await advance(150);
            expect(treeRoots).toEqual([entity.path]);
        } finally {
            tracker.dispose();
        }
    });

    it("keeps what a renewed watch holds when the subscription set omits it, without rescanning", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        const subscribed = { path: "/missing/sidebar", projectId: "project-2", workspaceId: "w2" };
        try {
            tracker.replace([subscribed]);
            await startTracking(tracker);
            await advance(150);
            expect(scan.diffReads).toBe(2);

            // A client's watch set and the phone's renewals each hold their own repositories.
            // Each used to retire the other's, so every renewal scanned from scratch.
            for (let round = 0; round < 10; round += 1) {
                tracker.replace([subscribed]);
                tracker.watch(entity);
                await advance(60_000);
            }
            expect(scan.diffReads).toBe(2);
            expect([...tracker.trackedKeys].sort()).toEqual(["project:project-1", "workspace:w2"]);

            tracker.replace([]);
            expect(tracker.trackedKeys).toEqual(["project:project-1"]);
        } finally {
            tracker.dispose();
        }
    });

    it("does not move a repository between holders that name different folders for it", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        const subfolder = { ...entity, path: `${entity.path}/src` };
        try {
            await startTracking(tracker);
            tracker.watch(subfolder);
            await advance(150);
            const scans = scan.diffReads;

            // Two sessions of one project, in different folders, renew in turn. Moving the
            // repository on every renewal threw its snapshot away and scanned it again each time.
            for (let round = 0; round < 10; round += 1) {
                tracker.watch(entity);
                tracker.watch(subfolder);
                await advance(60_000);
            }
            expect(scan.diffReads).toBe(scans);
            expect(tracker.snapshot(entity)).toBeDefined();

            // The subscription set names the folder it wants, and keeps it.
            tracker.replace([entity]);
            await advance(150);
            tracker.watch(subfolder);
            await advance(60_000);
            expect(scan.diffReads).toBe(scans + 1);
        } finally {
            tracker.dispose();
        }
    });

    it("forgets a repository at once, whoever holds it", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        try {
            tracker.replace([entity]);
            await startTracking(tracker);
            tracker.forget((held) => held.projectId === entity.projectId);
            expect(tracker.trackedKeys).toEqual([]);

            const reads = scan.fullStatusReads;
            await advance(60 * 60 * 1000);
            expect(scan.fullStatusReads).toBe(reads);
        } finally {
            tracker.dispose();
        }
    });

    it("settles an idle watched repository to one check every six hours", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const tree = {
            dispose: () => undefined,
            watch: (_root: string, observer: WorkingTreeObserver) => {
                setTimeout(() => observer.onWatching?.(true), 0);
                return () => undefined;
            },
        } as unknown as WorkingTreeWatcher;
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner(), tree);
        try {
            await startTracking(tracker);
            // Doubling from two minutes reaches the six-hour wait after about eight and a half hours.
            await renewFor(tracker, 9 * 60);
            const reads = scan.fullStatusReads;
            const diffs = scan.diffReads;
            await renewFor(tracker, 12 * 60);
            expect(scan.fullStatusReads - reads).toBe(2);
            // Each is a full scan: two hours have passed since the last one.
            expect(scan.diffReads - diffs).toBe(2);
        } finally {
            tracker.dispose();
        }
    });

    it("backs off a folder that keeps failing, however Git words the failure", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        let attempts = 0;
        const run: ScanGitRunner = async (options) => {
            if (options.args[0] === "status") attempts += 1;
            throw new Error(`fatal: not a git repository (attempt ${String(attempts)})`);
        };
        const tracker = new GitStateTracker(createRootContext(), run, owner());
        try {
            await renewFor(tracker, 2 * 60);
            const before = attempts;
            await renewFor(tracker, 2 * 60);
            expect(attempts).toBeGreaterThan(0);
            // Polled every thirty minutes once idle, rather than every thirty seconds.
            expect(attempts - before).toBeLessThanOrEqual(4);
        } finally {
            tracker.dispose();
        }
    });

    it("runs at most two full repository scans concurrently", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const scan = testScan();
        const run = scan.run;
        const releases: (() => void)[] = [];
        let active = 0;
        let maximumActive = 0;
        scan.run = async (options) => {
            if (options.args[0] === "status" && options.args.includes("--branch")) {
                active += 1;
                maximumActive = Math.max(maximumActive, active);
                await new Promise<void>((resolve) => {
                    releases.push(() => {
                        active -= 1;
                        resolve();
                    });
                });
            }
            return await run(options);
        };
        const tracker = new GitStateTracker(createRootContext(), scan.run, owner());
        for (let index = 0; index < 4; index += 1) {
            tracker.watch({
                path: `/missing/repository-${String(index)}`,
                projectId: `project-${String(index)}`,
            });
        }
        await settlePromises();
        await vi.advanceTimersByTimeAsync(150);
        await settlePromises();

        expect(active).toBe(2);
        expect(maximumActive).toBe(2);
        for (const release of releases.splice(0)) release();
        await settleUntil(() => active === 2);
        expect(active).toBe(2);
        for (const release of releases.splice(0)) release();
        await settleUntil(() => scan.fullStatusReads === 4);
        expect(scan.fullStatusReads).toBe(4);
        expect(maximumActive).toBe(2);
        tracker.dispose();
    });
});

describe("gitReferenceChangeAffectsSnapshot", () => {
    it("fans shared ref events only to worktrees whose visible state can change", () => {
        const snapshot = stampedSnapshot();

        expect(gitReferenceChangeAffectsSnapshot(snapshot, "heads/main.lock")).toBe(true);
        expect(gitReferenceChangeAffectsSnapshot(snapshot, "heads/other")).toBe(false);
        expect(gitReferenceChangeAffectsSnapshot(snapshot, "remotes/origin/main")).toBe(true);
        expect(gitReferenceChangeAffectsSnapshot(snapshot, "remotes/origin/other")).toBe(false);
        expect(gitReferenceChangeAffectsSnapshot(snapshot, "tags/v1.0.0")).toBe(false);
        expect(gitReferenceChangeAffectsSnapshot(snapshot, undefined)).toBe(true);
    });

    it("watches the local default branch and any origin ref without a remote base", () => {
        const feature = {
            ...stampedSnapshot(),
            facts: { ahead: 0, behind: 0, branch: "feature", detached: false },
        };
        const localBase = { ...feature, baseRef: "refs/heads/master" };
        expect(gitReferenceChangeAffectsSnapshot(localBase, "heads/master")).toBe(true);
        expect(gitReferenceChangeAffectsSnapshot(localBase, "heads/main")).toBe(false);
        expect(gitReferenceChangeAffectsSnapshot(localBase, "heads/other")).toBe(false);
        expect(gitReferenceChangeAffectsSnapshot(localBase, "remotes/origin/main")).toBe(true);

        const { baseRef: _baseRef, ...headBase } = feature;
        expect(gitReferenceChangeAffectsSnapshot(headBase, "heads/main")).toBe(true);
        expect(gitReferenceChangeAffectsSnapshot(headBase, "heads/master")).toBe(true);
        expect(gitReferenceChangeAffectsSnapshot(headBase, "heads/other")).toBe(false);
        expect(gitReferenceChangeAffectsSnapshot(headBase, "remotes/origin/trunk")).toBe(true);
        expect(gitReferenceChangeAffectsSnapshot(headBase, "remotes/upstream/main")).toBe(false);
    });
});

interface TestScan {
    diffReads: number;
    /** Whether the folder is a repository; Git fails outside one. */
    repository: boolean;
    fullStatusReads: number;
    pathStatusDirty: boolean;
    /** Answers a scoped status for the paths after `--`, overriding `pathStatusDirty`. */
    pathStatus: ((paths: readonly string[]) => string) | undefined;
    pathStatusReads: number;
    run: ScanGitRunner;
    statusEntries: string[];
}

function testScan(): TestScan {
    const scan: TestScan = {
        diffReads: 0,
        fullStatusReads: 0,
        pathStatusDirty: false,
        pathStatus: undefined,
        pathStatusReads: 0,
        repository: true,
        statusEntries: [],
        run: async (options) => {
            const command = options.args[0];
            if (!scan.repository) {
                throw new Error("fatal: not a git repository (or any of the parent directories)");
            }
            if (command === "status") {
                if (options.args.includes("--branch")) {
                    scan.fullStatusReads += 1;
                    return result(
                        [
                            `# branch.oid ${HEAD}`,
                            "# branch.head main",
                            "# branch.upstream origin/main",
                            "# branch.ab +0 -0",
                            ...scan.statusEntries,
                            "",
                        ].join("\0"),
                    );
                }
                scan.pathStatusReads += 1;
                if (scan.pathStatus !== undefined) {
                    return result(
                        scan.pathStatus(options.args.slice(options.args.indexOf("--") + 1)),
                    );
                }
                return result(scan.pathStatusDirty ? "? src/tracked.ts\0" : "");
            }
            if (command === "rev-parse") {
                if (options.args.includes("--verify")) return result(`${HEAD}\n`);
                if (options.args.includes("--git-common-dir")) {
                    return result(`${options.cwd}/.git\n${options.cwd}/.git\n`);
                }
                return result(`${options.cwd}/.git\n`);
            }
            if (command === "merge-base") return result(`${HEAD}\n`);
            if (command === "diff") {
                scan.diffReads += 1;
                return result("");
            }
            throw new Error(`Unexpected Git command: ${options.args.join(" ")}`);
        },
    };
    return scan;
}

function result(stdout: string): ScanGitResult {
    return { stdout, stdoutBytes: Buffer.from(stdout), truncated: false };
}

function owner(): GitStateTrackerOwner {
    let version = 0;
    return {
        deliver: async () => undefined,
        report: () => undefined,
        stamp: (state) => ({ ...state, generation: "test", version: ++version }),
    };
}

async function startTracking(tracker: GitStateTracker): Promise<void> {
    tracker.watch(entity);
    await settlePromises();
    await vi.advanceTimersByTimeAsync(150);
    await settlePromises();
    expect(tracker.snapshot(entity)).toBeDefined();
}

/** Renews the watch every minute, as its holders do, for this many minutes. */
async function renewFor(tracker: GitStateTracker, minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute += 1) {
        tracker.watch(entity);
        await advance(60_000);
    }
}

async function advance(milliseconds: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(milliseconds);
    await settlePromises();
}

/** Lets real filesystem reads made by fingerprinting finish while the clock stays frozen. */
async function settleIo(predicate: () => boolean): Promise<void> {
    for (let index = 0; index < 200; index += 1) {
        if (predicate()) return;
        await vi.advanceTimersByTimeAsync(0);
        await stat(tmpdir());
    }
    throw new Error("Timed out waiting for filesystem work to settle.");
}

async function settlePromises(): Promise<void> {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

async function settleUntil(predicate: () => boolean): Promise<void> {
    for (let index = 0; index < 1_000; index += 1) {
        if (predicate()) return;
        await Promise.resolve();
    }
    throw new Error("Timed out waiting for the tracker queue to settle.");
}

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Timed out waiting for Git tracking.");
}

async function waitForNoChange(read: () => number, durationMs: number): Promise<void> {
    const initial = read();
    const deadline = Date.now() + durationMs;
    while (Date.now() < deadline) {
        expect(read()).toBe(initial);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

async function waitForSettled(
    idle: () => boolean,
    read: () => number,
    durationMs: number,
): Promise<void> {
    const deadline = Date.now() + 5_000;
    let observed = read();
    let stableSince = Date.now();
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const current = read();
        if (!idle() || current !== observed) {
            observed = current;
            stableSince = Date.now();
        } else if (Date.now() - stableSince >= durationMs) {
            return;
        }
    }
    throw new Error("Timed out waiting for initial Git tracking to settle.");
}

function stampedSnapshot(): GitChangeSnapshot {
    const state: GitChangeState = {
        base: HEAD,
        baseRef: "refs/remotes/origin/main",
        changedFiles: 0,
        comparison: "ready",
        conflicted: false,
        countsExact: true,
        deletions: 0,
        facts: {
            ahead: 0,
            behind: 0,
            branch: "main",
            detached: false,
            head: HEAD,
            upstream: "origin/main",
        },
        files: [],
        filesTruncated: false,
        insertions: 0,
        scannedAt: 1,
    };
    return { ...state, generation: "test", version: 1 };
}
