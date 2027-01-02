import type { Sidebar } from "@slopus/happy-agent-client";
import { Value } from "@sinclair/typebox/value";
import { sidebarSchema } from "@slopus/happy-agent-client";
import { afterEach, describe, expect, it } from "vitest";

import { SidebarError, type SidebarErrorCode } from "../../sources/sidebar/index.js";
import { TeamAuthenticationError } from "../../sources/team/index.js";
import { laidOut, member, sidebarWorld, type SidebarWorld } from "./support/sidebarWorld.js";

const ALICE = "alice0000000000000000001";
const BOB = "bob00000000000000000000002";

const worlds: SidebarWorld[] = [];
afterEach(() => {
    for (const world of worlds.splice(0)) world.close();
});

async function makeWorld(options: { team?: boolean } = {}): Promise<SidebarWorld> {
    const world = await sidebarWorld(options);
    worlds.push(world);
    return world;
}

/** Two bots, two tasks, and a vault, as an installation that never had this layout holds them. */
async function furnished(): Promise<{ world: SidebarWorld; home: string; list: string }> {
    const world = await makeWorld();
    await world.addBot("chief");
    await world.addBot("writer");
    await world.addTask("older", "standalone");
    await world.addTask("newer", "standalone");
    await world.setVaultMembers("papers", null);
    const sidebar = await world.sidebar.read(world.ctx);
    return { world, home: sidebar.spaces[0]!.id, list: sidebar.spaces[0]!.widgets[0]!.id };
}

async function refused(change: Promise<unknown>, code: SidebarErrorCode): Promise<void> {
    await expect(change).rejects.toSatisfy(
        (error) => error instanceof SidebarError && error.code === code,
    );
}

/** The layout says the same thing however it is read, and after a restart. */
async function survivesRestart(world: SidebarWorld, expected: Sidebar): Promise<void> {
    world.restart();
    const again = await world.sidebar.read(world.ctx);
    expect(again).toEqual(expected);
    expect(Value.Check(sidebarSchema, again)).toBe(true);
}

describe("the first sidebar", () => {
    it("pins the pages and lays out what was there in the orders it had", async () => {
        const { world } = await furnished();
        const sidebar = await world.sidebar.read(world.ctx);
        expect(sidebar.spaces.map(({ name }) => name)).toEqual(["Home"]);
        expect(laidOut(sidebar)).toEqual({
            widgets: [["nav:activity", "nav:artifacts"]],
            recents: ["bot:chief", "bot:writer", "task:newer", "task:older", "vault:papers"],
            hidden: [],
        });
        expect(sidebar.revision).toBe(1);
        // Reading again writes and announces nothing.
        expect(world.events).toHaveLength(1);
        await survivesRestart(world, sidebar);
        expect(world.events).toHaveLength(1);
    });

    it("places what appeared since at the bottom, and never a second time", async () => {
        const { world, home } = await furnished();
        await world.addBot("helper", "agent0");
        expect(laidOut(await world.sidebar.read(world.ctx)).recents.at(-1)).toBe("bot:helper");
        await world.change({ type: "removeEntry", spaceId: home, item: "bot:helper" });
        const sidebar = await world.sidebar.read(world.ctx);
        expect(laidOut(sidebar).recents).not.toContain("bot:helper");
        expect(laidOut(sidebar).hidden).toEqual(["bot:helper"]);
    });
});

describe("pins and order", () => {
    it("pins, reorders, and unpins, and keeps it all through a restart", async () => {
        const { world, home, list } = await furnished();
        const { madeId: icons } = await world.change({
            type: "createWidget",
            spaceId: home,
            kind: "icons",
            after: null,
        });
        const pin = async (item: string, widgetId: string | null, after?: string | null) =>
            (await world.change({ type: "moveEntry", spaceId: home, item, widgetId, after }))
                .sidebar;
        await pin("bot:writer", icons!);
        await pin("bot:chief", icons!);
        await pin("bot:chief", icons!, null);
        await pin("task:older", list, "nav:activity");
        const pinned = await pin("vault:papers", list, null);
        expect(laidOut(pinned)).toEqual({
            widgets: [
                ["bot:chief", "bot:writer"],
                ["vault:papers", "nav:activity", "task:older", "nav:artifacts"],
            ],
            recents: ["task:newer"],
            hidden: [],
        });
        await survivesRestart(world, pinned);

        // Unpinned without a place, an item comes first in the recents.
        expect(laidOut(await pin("bot:writer", null)).recents).toEqual([
            "bot:writer",
            "task:newer",
        ]);
        expect(laidOut(await pin("bot:writer", null, "task:newer")).recents).toEqual([
            "task:newer",
            "bot:writer",
        ]);
    });

    it("writes and announces nothing for a move to where the item stands", async () => {
        const { world, home } = await furnished();
        const before = await world.sidebar.read(world.ctx);
        for (const after of ["bot:chief", undefined]) {
            const { sidebar } = await world.change({
                type: "moveEntry",
                spaceId: home,
                item: "bot:writer",
                widgetId: null,
                ...(after === undefined ? {} : { after }),
            });
            expect(sidebar).toEqual(before);
        }
        expect(world.events).toHaveLength(1);
    });

    it("keeps an order through hundreds of moves between the same neighbours", async () => {
        const { world, home } = await furnished();
        for (let round = 0; round < 150; round += 1) {
            await world.change({
                type: "moveEntry",
                spaceId: home,
                item: round % 2 === 0 ? "task:newer" : "task:older",
                widgetId: null,
                after: "bot:chief",
            });
        }
        expect(laidOut(await world.sidebar.read(world.ctx)).recents).toEqual([
            "bot:chief",
            "task:older",
            "task:newer",
            "bot:writer",
            "vault:papers",
        ]);
    });

    it("keeps spaces independent, and refuses to delete the last", async () => {
        const { world, home, list } = await furnished();
        const made = await world.change({ type: "createSpace", mutationId: "once" });
        const again = await world.change({ type: "createSpace", mutationId: "once" });
        expect(again).toEqual(made);
        expect(made.sidebar.spaces.map(({ name }) => name)).toEqual(["Home", "Space 2"]);
        expect(laidOut(made.sidebar, 1).widgets).toEqual([[]]);
        expect(laidOut(made.sidebar, 1).recents).toHaveLength(5);

        await world.change({
            type: "moveEntry",
            spaceId: home,
            item: "bot:chief",
            widgetId: list,
        });
        const { sidebar } = await world.change({
            type: "updateSpace",
            spaceId: made.madeId!,
            name: "  Work ",
            after: null,
        });
        expect(sidebar.spaces.map(({ name }) => name)).toEqual(["Work", "Home"]);
        expect(laidOut(sidebar).recents[0]).toBe("bot:chief");
        await world.change({ type: "deleteSpace", spaceId: home });
        await world.change({ type: "deleteSpace", spaceId: home });
        await refused(world.change({ type: "deleteSpace", spaceId: made.madeId! }), "last_space");
    });

    it("sends a deleted group's items to the top of the recents", async () => {
        const { world, list } = await furnished();
        const { recents } = laidOut(await world.sidebar.read(world.ctx));
        const { sidebar } = await world.change({ type: "deleteWidget", widgetId: list });
        expect(laidOut(sidebar)).toMatchObject({
            widgets: [],
            recents: ["nav:activity", "nav:artifacts", ...recents],
        });
    });

    it("refuses what has no place and leaves the layout as it was", async () => {
        const { world, home } = await furnished();
        const { madeId: avatars } = await world.change({
            type: "createWidget",
            spaceId: home,
            kind: "avatars",
        });
        const move = (item: string, widgetId: string | null, after?: string) =>
            world.change({
                type: "moveEntry",
                spaceId: home,
                item,
                widgetId,
                ...(after === undefined ? {} : { after }),
            });
        for (const item of ["bot:chief", "bot:writer", "task:newer"]) await move(item, avatars!);
        const before = await world.sidebar.read(world.ctx);
        await refused(move("task:older", avatars!), "too_many_avatars");
        await refused(move("bot:chief", null, "bot:writer"), "conflict");
        await refused(move("bot:chief", null, "bot:chief"), "conflict");
        await refused(move("bot:unknown", null), "not_found");
        await refused(move("bot:chief", "nowhere"), "not_found");
        await refused(
            world.change({ type: "updateSpace", spaceId: home, name: "\n" }),
            "invalid_request",
        );
        const { madeId } = await world.change({
            type: "createSplit",
            spaceId: home,
            item: "task:older",
            onto: "vault:papers",
            side: "leading",
        });
        await refused(move(`split:${madeId!}`, avatars!), "not_a_list");
        await world.change({ type: "separateSplit", splitId: madeId! });
        const after = await world.sidebar.read(world.ctx);
        expect(laidOut(after).widgets).toEqual(laidOut(before).widgets);
    });
});

describe("what changes by itself", () => {
    it("raises a conversation the person writes in, unless it is pinned", async () => {
        const { world, home, list } = await furnished();
        await world.sendMessage("olderagent");
        const recents = async () => laidOut(await world.sidebar.read(world.ctx)).recents;
        expect(await recents()).toEqual([
            "task:older",
            "bot:chief",
            "bot:writer",
            "task:newer",
            "vault:papers",
        ]);
        expect(world.events.at(-1)).toMatchObject({ background: true });

        const announced = world.events.length;
        await world.sendMessage("olderagent");
        await world.sendMessage("writeragent", { messageOrigin: "agent" });
        expect(world.events).toHaveLength(announced);

        await world.change({
            type: "moveEntry",
            spaceId: home,
            item: "bot:writer",
            widgetId: list,
        });
        await world.sendMessage("writeragent");
        expect(await recents()).not.toContain("bot:writer");

        await world.change({ type: "removeEntry", spaceId: home, item: "bot:chief" });
        await world.sendMessage("chiefagent");
        expect((await recents())[0]).toBe("bot:chief");
    });

    it("puts a new bot, task, and vault on top, and passes by someone who never looked", async () => {
        const world = await makeWorld();
        await world.addBot("chief");
        expect(world.events).toEqual([]);
        await world.sidebar.read(world.ctx);
        await world.addBot("maker");
        await world.addTask("fresh", "standalone");
        await world.setVaultMembers("papers", null);
        expect(laidOut(await world.sidebar.read(world.ctx)).recents).toEqual([
            "vault:papers",
            "task:fresh",
            "bot:maker",
            "bot:chief",
        ]);
    });

    it("keeps the place of what the person stops seeing", async () => {
        const { world, home } = await furnished();
        const before = await world.sidebar.read(world.ctx);
        await world.setTaskStatus("newer", "archived");
        const without = await world.sidebar.read(world.ctx);
        expect(without.revision).toBeGreaterThan(before.revision);
        expect(laidOut(without).recents).not.toContain("task:newer");
        await refused(
            world.change({ type: "openEntry", spaceId: home, item: "task:newer" }),
            "not_found",
        );
        await world.setTaskStatus("newer", "active");
        expect(laidOut(await world.sidebar.read(world.ctx))).toEqual(laidOut(before));
    });

    it("drops what is deleted for good, out of splits and folders too", async () => {
        const { world, home } = await furnished();
        await world.change({
            type: "createSplit",
            spaceId: home,
            item: "task:newer",
            onto: "bot:chief",
            side: "trailing",
        });
        const { madeId } = await world.change({
            type: "createFolder",
            spaceId: home,
            items: ["task:older", "vault:papers"],
        });
        for (const id of ["newer", "older"]) {
            const at = world.tasks.findIndex((task) => task.id === id);
            const [task] = world.tasks.splice(at, 1);
            await world.announce("tasks", { type: "task_deleted", task });
        }
        const sidebar = await world.sidebar.read(world.ctx);
        expect(laidOut(sidebar).recents[0]).toBe("bot:chief");
        expect(sidebar.splits).toEqual([]);
        expect(sidebar.folders).toMatchObject([{ id: madeId, items: ["vault:papers"] }]);
    });

    it("takes a vault out when its member leaves, and not one they only visited", async () => {
        const { world } = await furnished();
        await world.setVaultMembers("visited");
        await world.sidebar.visit(world.ctx, "vault:visited");
        await world.setVaultMembers("papers");
        await world.setVaultMembers("visited");
        const { recents } = laidOut(await world.sidebar.read(world.ctx));
        expect(recents[0]).toBe("vault:visited");
        expect(recents).not.toContain("vault:papers");
        await world.setVaultMembers("papers", null);
        expect(laidOut(await world.sidebar.read(world.ctx)).recents[0]).toBe("vault:papers");
    });
});

describe("visits", () => {
    it("places what has no place, and ignores what it cannot name", async () => {
        const { world } = await furnished();
        world.artifacts.set("report", "active");
        const before = await world.sidebar.read(world.ctx);
        for (const item of ["bot:chief", "channel:general", "artifact:gone", "split:none", "?"])
            expect(await world.sidebar.visit(world.ctx, item)).toEqual(before);
        expect(laidOut(await world.sidebar.visit(world.ctx, "artifact:report")).recents[0]).toBe(
            "artifact:report",
        );
        // The task's own conversation is the task.
        expect(
            (await world.sidebar.visit(world.ctx, "agent:olderagent")).entries.some(
                ({ item }) => item === "agent:olderagent",
            ),
        ).toBe(false);
    });

    it("places a subtask only where nothing above it stands, and never a project's", async () => {
        const { world, home } = await furnished();
        world.agents.set("subtask", { parent: "olderagent", metadata: {} });
        world.agents.set("projectagent", { parent: null, metadata: {} });
        world.agents.set("projecthelper", { parent: "projectagent", metadata: {} });
        const before = await world.sidebar.read(world.ctx);
        for (const item of ["agent:subtask", "agent:projectagent", "agent:projecthelper"])
            expect(await world.sidebar.visit(world.ctx, item)).toEqual(before);
        await world.change({ type: "removeEntry", spaceId: home, item: "task:older" });
        expect(laidOut(await world.sidebar.visit(world.ctx, "agent:subtask")).recents[0]).toBe(
            "agent:subtask",
        );
        await world.archiveAgent("subtask");
        expect(laidOut(await world.sidebar.read(world.ctx)).recents).not.toContain("agent:subtask");
    });
});

describe("splits", () => {
    it("joins two items in one place, resizes, swaps, and comes apart", async () => {
        const { world, home } = await furnished();
        const made = await world.change({
            type: "createSplit",
            spaceId: home,
            item: "task:older",
            onto: "bot:writer",
            side: "leading",
            mutationId: "split",
        });
        const split = `split:${made.madeId!}`;
        expect(laidOut(made.sidebar).recents).toEqual([
            "bot:chief",
            split,
            "task:newer",
            "vault:papers",
        ]);
        expect(made.sidebar.splits).toEqual([
            {
                id: made.madeId,
                spaceId: home,
                items: ["task:older", "bot:writer"],
                ratio: 0.5,
            },
        ]);
        const { sidebar } = await world.change({
            type: "updateSplit",
            splitId: made.madeId!,
            ratio: 0.3,
            items: ["bot:writer", "task:older"],
        });
        expect(sidebar.splits).toMatchObject([{ items: ["bot:writer", "task:older"], ratio: 0.3 }]);
        await survivesRestart(world, sidebar);

        // While one half is unseen the other stands alone, and both come back.
        await world.setTaskStatus("older", "archived");
        const alone = await world.sidebar.read(world.ctx);
        expect(laidOut(alone).recents[1]).toBe("bot:writer");
        expect(alone.splits).toEqual([]);
        await world.setTaskStatus("older", "active");
        expect(laidOut(await world.sidebar.read(world.ctx)).recents[1]).toBe(split);

        await world.sendMessage("olderagent");
        expect(laidOut(await world.sidebar.read(world.ctx)).recents[0]).toBe(split);
        const apart = await world.change({ type: "separateSplit", splitId: made.madeId! });
        expect(laidOut(apart.sidebar).recents.slice(0, 2)).toEqual(["bot:writer", "task:older"]);
    });

    it("leaves the other half in place when one is moved, and hides both when removed", async () => {
        const { world, home, list } = await furnished();
        const join = async (item: string, onto: string) =>
            (
                await world.change({
                    type: "createSplit",
                    spaceId: home,
                    item,
                    onto,
                    side: "trailing",
                })
            ).madeId!;
        await join("task:older", "bot:chief");
        const moved = await world.change({
            type: "moveEntry",
            spaceId: home,
            item: "bot:chief",
            widgetId: list,
            after: null,
        });
        expect(laidOut(moved.sidebar).widgets[0]![0]).toBe("bot:chief");
        expect(laidOut(moved.sidebar).recents[0]).toBe("task:older");

        const split = await join("vault:papers", "task:older");
        await refused(join("bot:writer", "task:older"), "conflict");
        const { sidebar } = await world.change({
            type: "removeEntry",
            spaceId: home,
            item: `split:${split}`,
        });
        expect(laidOut(sidebar).hidden).toEqual(["task:older", "vault:papers"]);
        expect(sidebar.splits).toEqual([]);
    });
});

describe("folders", () => {
    it("groups items where the first stood, reorders them, and ungroups in place", async () => {
        const { world, home, list } = await furnished();
        const made = await world.change({
            type: "createFolder",
            spaceId: home,
            name: "Launch",
            items: ["bot:writer", "task:older"],
        });
        const folder = `folder:${made.madeId!}`;
        expect(laidOut(made.sidebar).recents).toEqual([
            "bot:chief",
            folder,
            "task:newer",
            "vault:papers",
        ]);
        expect(made.sidebar.folders).toEqual([
            {
                id: made.madeId,
                name: "Launch",
                items: ["bot:writer", "task:older"],
                createdBy: "standalone",
                revision: 1,
                shared: false,
                avatar: null,
            },
        ]);
        await world.change({
            type: "moveFolderItem",
            folderId: made.madeId!,
            item: "vault:papers",
            after: null,
            spaceId: home,
        });
        const pinned = await world.change({
            type: "moveEntry",
            spaceId: home,
            item: folder,
            widgetId: list,
        });
        expect(pinned.sidebar.folders[0]).toMatchObject({
            items: ["vault:papers", "bot:writer", "task:older"],
            revision: 2,
        });
        expect(laidOut(pinned.sidebar).widgets[0]!.at(-1)).toBe(folder);
        await survivesRestart(world, pinned.sidebar);

        // A message to what a pinned folder holds leaves the folder where it is.
        await world.sendMessage("olderagent");
        expect(laidOut(await world.sidebar.read(world.ctx))).toEqual(laidOut(pinned.sidebar));

        const out = await world.change({
            type: "removeFolderItem",
            folderId: made.madeId!,
            item: "bot:writer",
            spaceId: home,
        });
        expect(laidOut(out.sidebar).widgets[0]!.slice(-2)).toEqual([folder, "bot:writer"]);
        const { sidebar } = await world.change({ type: "deleteFolder", folderId: made.madeId! });
        expect(laidOut(sidebar).widgets[0]!.slice(-3)).toEqual([
            "vault:papers",
            "task:older",
            "bot:writer",
        ]);
        await refused(world.sidebar.folder(world.ctx, made.madeId!), "not_found");
    });

    it("keeps an item in one folder, takes no folder, and lets one be moved out", async () => {
        const { world, home } = await furnished();
        const create = (...items: string[]) =>
            world.change({ type: "createFolder", spaceId: home, items });
        const first = (await create("bot:chief", "task:newer")).madeId!;
        const second = await create("bot:writer", "bot:chief");
        expect(new Map(second.sidebar.folders.map(({ id, items }) => [id, items]))).toEqual(
            new Map([
                [first, ["task:newer"]],
                [second.madeId!, ["bot:writer", "bot:chief"]],
            ]),
        );
        await refused(create(`folder:${first}`), "conflict");
        const { sidebar } = await world.change({
            type: "moveEntry",
            spaceId: home,
            item: "bot:chief",
            widgetId: null,
            after: "bot:writer",
        });
        const at = laidOut(sidebar).recents.indexOf(`folder:${second.madeId!}`);
        expect(laidOut(sidebar).recents[at + 1]).toBe("bot:chief");
        expect(await world.sidebar.folder(world.ctx, second.madeId!)).toMatchObject({
            folder: { name: "Folder", items: ["bot:writer"] },
            placed: [{ spaceId: home, widgetId: null }],
            canShare: false,
        });
        // Hidden, a folder gives its items their own places back.
        const hidden = await world.change({
            type: "removeEntry",
            spaceId: home,
            item: `folder:${second.madeId!}`,
        });
        expect(hidden.sidebar.folders.map(({ id }) => id)).toEqual([first]);
        expect(laidOut(await world.sidebar.read(world.ctx)).recents).toContain("bot:writer");
    });
});

it("keeps each team member's layout their own", async () => {
    const world = await makeWorld({ team: true });
    const alice = member(world.ctx, ALICE);
    const bob = member(world.ctx, BOB);
    await world.addBot("chief");
    await world.addTask("shared", ALICE, BOB);
    await world.addTask("private", ALICE);
    const first = await world.sidebar.read(alice);
    const other = await world.sidebar.read(bob);
    expect(laidOut(first).recents).toEqual(["bot:chief", "task:private", "task:shared"]);
    expect(laidOut(other).recents).toEqual(["bot:chief", "task:shared"]);

    const home = other.spaces[0]!.id;
    await refused(
        world.change({ type: "updateSpace", spaceId: home, name: "Mine" }, alice),
        "not_found",
    );
    await refused(
        world.change(
            { type: "moveEntry", spaceId: home, item: "task:private", widgetId: null },
            bob,
        ),
        "not_found",
    );
    world.events.length = 0;
    await world.sendMessage("sharedagent", { messageOrigin: "user", userId: BOB });
    expect(world.events.map(({ owner }) => owner)).toEqual([BOB]);
    expect(await world.sidebar.read(alice)).toEqual(first);
    await expect(world.sidebar.read(world.ctx)).rejects.toThrow(TeamAuthenticationError);
});
