import type { Sidebar } from "@slopus/happy-agent-client";
import { createAgentGym, frameEvent, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running: AgentGym[] = [];
afterEach(async () => {
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
});

async function startGym(): Promise<AgentGym> {
    const gym = await createAgentGym({
        inference: () => ({ content: [{ type: "text", text: "Done." }] }),
    });
    running.push(gym);
    return gym;
}

const recentsOf = (sidebar: Sidebar): string[] =>
    sidebar.entries.filter(({ widgetId }) => widgetId === null).map(({ item }) => item);

/** The order every kind keeps for itself, which arranging the sidebar must never change. */
async function ownOrders(gym: AgentGym) {
    const [bots, tasks, bootstrap] = [
        await gym.client.listBots(),
        await gym.client.listTasks({ scope: "joined" }),
        await gym.client.getDesktopBootstrap(),
    ];
    return {
        bots: bots.bots.map(({ id, orderKey }) => [id, orderKey]),
        memberships: bootstrap.taskMemberships?.map(({ taskId, orderKey }) => [taskId, orderKey]),
        tasks: tasks.tasks.map(({ id }) => id),
        vaults: bootstrap.surfaces?.map(({ id, members }) => [id, members]),
        projects: bootstrap.projects.map(({ id, orderKey }) => [id, orderKey]),
    };
}

describe("the sidebar layout through the public Happy Agent API", () => {
    it("lays out what exists in its own orders, and keeps both through a restart", async () => {
        const gym = await startGym();
        const { capabilities } = await gym.client.getHealth();
        expect(capabilities).toMatchObject({
            sidebarLayout: true,
            sidebarSplits: true,
            sidebarFolders: true,
        });
        // Before anyone reads a layout: two bots and two tasks, each list put in its own order.
        const first = (await gym.client.createBot({ name: "First" })).bot;
        const second = (await gym.client.createBot({ name: "Second" })).bot;
        await gym.client.reorderBot(second.id, { afterId: null }, { ifMatch: second.version });
        const older = (await gym.client.createTask({ name: "Older" })).task;
        const newer = (await gym.client.createTask({ name: "Newer" })).task;
        await gym.client.reorderTask(older.id, { afterId: null });
        const vault = (await gym.client.createSurface({ type: "vault", name: "Papers" })).surface;
        const orders = await ownOrders(gym);

        const { cursor, ...sidebar } = await gym.client.getSidebar();
        expect(sidebar.spaces.map(({ name }) => name)).toEqual(["Home"]);
        expect(recentsOf(sidebar)).toEqual([
            ...orders.bots.map(([id]) => `bot:${id!}`),
            `task:${older.id}`,
            `task:${newer.id}`,
            `vault:${vault.id}`,
        ]);
        expect(recentsOf(sidebar).indexOf(`bot:${second.id}`)).toBeLessThan(
            recentsOf(sidebar).indexOf(`bot:${first.id}`),
        );

        const home = sidebar.spaces[0]!;
        const stream = gym.stream("/v0/events/stream", { after: cursor });
        try {
            await stream.opened();
            const pinned = await gym.client.moveSidebarEntry({
                spaceId: home.id,
                item: `task:${newer.id}`,
                widgetId: home.widgets[0]!.id,
                afterItem: null,
                mutationId: "pin",
            });
            // The first read's own event comes before it: the cursor was taken before the read.
            const live = await stream.waitFor(
                (frame) =>
                    frameEvent(frame)?.type === "sidebar.updated" &&
                    JSON.stringify(frameEvent(frame)?.payload).includes("mutationId"),
                "the pin's event",
            );
            expect(frameEvent(live)?.payload).toEqual({
                revision: pinned.revision,
                mutationId: "pin",
            });
        } finally {
            stream.close();
        }
        const split = await gym.client.createSidebarSplit({
            spaceId: home.id,
            item: `bot:${first.id}`,
            onto: `bot:${second.id}`,
            side: "leading",
        });
        const folder = await gym.client.createSidebarFolder({
            spaceId: home.id,
            name: "Work",
            items: [`task:${older.id}`, `vault:${vault.id}`],
        });
        expect(split.splitId).toEqual(expect.any(String));
        expect(folder.folders).toMatchObject([{ id: folder.folderId, name: "Work" }]);
        await gym.client.moveSidebarEntry({
            spaceId: home.id,
            item: `folder:${folder.folderId!}`,
            widgetId: home.widgets[0]!.id,
        });
        const { cursor: _cursor, ...arranged } = await gym.client.getSidebar();
        expect(
            arranged.entries.filter(({ widgetId }) => widgetId !== null).map(({ item }) => item),
        ).toEqual([
            `task:${newer.id}`,
            "nav:activity",
            "nav:artifacts",
            `folder:${folder.folderId!}`,
        ]);
        expect(await ownOrders(gym)).toEqual(orders);

        await gym.restart();
        const { cursor: _after, ...restarted } = await gym.client.getSidebar();
        expect(restarted).toEqual(arranged);
        expect(await ownOrders(gym)).toEqual(orders);

        // And the other way round: a kind's own order leaves the sidebar alone.
        await gym.client.reorderTask(newer.id, { afterId: null });
        const { cursor: _last, ...reordered } = await gym.client.getSidebar();
        expect(reordered).toEqual(arranged);
        expect(gym.errors).toEqual([]);
    });

    it("raises what the person writes in, makes, or opens, and leaves pins alone", async () => {
        const gym = await startGym();
        const bot = (await gym.client.createBot({ name: "Helper" })).bot;
        const { spaces } = await gym.client.getSidebar();
        const task = (await gym.client.createTask({ name: "Made since", mutationId: "make" })).task;
        expect(recentsOf(await gym.client.getSidebar())[0]).toBe(`task:${task.id}`);

        await gym.send("Hello", { sessionId: bot.agent.id });
        await expect
            .poll(async () => recentsOf(await gym.client.getSidebar())[0], { timeout: 30_000 })
            .toBe(`bot:${bot.id}`);

        const spaceId = spaces[0]!.id;
        const hidden = await gym.client.removeSidebarEntry({ spaceId, item: `bot:${bot.id}` });
        expect(hidden.hidden).toEqual([{ spaceId, item: `bot:${bot.id}` }]);
        const visited = await gym.client.openSidebarEntry({ item: `agent:${bot.agent.id}` });
        expect(recentsOf(visited)[0]).toBe(`bot:${bot.id}`);
        expect(visited.hidden).toEqual([]);
    });

    it("answers each refusal with its own code", async () => {
        const gym = await startGym();
        const { spaces } = await gym.client.getSidebar();
        const spaceId = spaces[0]!.id;
        const move = { spaceId, widgetId: null };
        for (const [change, status, code] of [
            [gym.client.moveSidebarEntry({ ...move, item: "channel:x1" }), 400, "invalid_request"],
            [gym.client.moveSidebarEntry({ ...move, item: "bot:missing" }), 404, "not_found"],
            [
                gym.client.moveSidebarEntry({
                    ...move,
                    item: "nav:activity",
                    afterItem: "nav:artifacts",
                }),
                409,
                "conflict",
            ],
            [gym.client.deleteSidebarSpace(spaceId), 409, "last_space"],
            [gym.client.createSidebarSpace({ name: " " }), 400, "invalid_request"],
            [gym.client.getSidebarFolder("missing"), 404, "not_found"],
        ] as const) {
            await expect(change).rejects.toMatchObject({ status, code });
        }
    });
});
