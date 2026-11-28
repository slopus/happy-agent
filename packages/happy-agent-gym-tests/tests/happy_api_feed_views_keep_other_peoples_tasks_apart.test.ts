import type { FeedItem, HappyAgentClient } from "@slopus/happy-agent-client";
import { runGymSql, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

import { surfaceTeamClients } from "./support/surfaceTeamClients.js";

const running = new Set<AgentGym>();
afterEach(async () => {
    await Promise.all([...running].map((gym) => gym.dispose()));
    running.clear();
});

async function team() {
    const clients = await surfaceTeamClients({ timeoutMs: 20_000 });
    running.add(clients.gym);
    return clients;
}

/** Wait until the reader's feed holds an entry about `id` that passes `check`. */
async function entry(
    gym: AgentGym,
    client: HappyAgentClient,
    id: string,
    check: (item: FeedItem) => boolean = () => true,
): Promise<FeedItem> {
    return await gym.waitUntil(async () => {
        const { items } = await client.getFeed({ limit: 200 });
        return items.find((item) => item.subject.id === id && check(item));
    }, `the feed entry about ${id}`);
}

describe("feed views", () => {
    it("keep other people's tasks in Team and everything else in Main, read and closed apart", async () => {
        const { gym, alice, bob, tokenFor } = await team();
        expect((await bob.getHealth()).capabilities?.feedViews).toBe(true);
        const alicesTask = (await alice.createTask({ name: "Alice's launch" })).task;
        const bobsTask = (await bob.createTask({ name: "Bob's errand" })).task;
        const list = (await alice.createArtifact({ type: "todo", title: "Shopping" })).artifact;

        expect(await entry(gym, bob, alicesTask.id)).toMatchObject({ view: "team", seenAt: null });
        expect(await entry(gym, bob, bobsTask.id)).toMatchObject({ view: "main" });
        expect(await entry(gym, bob, list.id)).toMatchObject({ view: "main", seenAt: null });
        expect(await entry(gym, alice, alicesTask.id)).toMatchObject({ view: "main" });
        expect(await entry(gym, alice, bobsTask.id)).toMatchObject({ view: "team" });

        const both = await bob.getFeed();
        expect(both).toMatchObject({ unread: 2, unreadByView: { main: 1, team: 1 } });
        const teamView = await bob.getFeed({ view: "team" });
        expect(teamView.items.map((item) => item.subject.id)).toEqual([alicesTask.id]);
        const mainView = await bob.getFeed({ view: "main", subjects: ["artifact", "task"] });
        expect(mainView.items.map((item) => item.subject.id).sort()).toEqual(
            [bobsTask.id, list.id].sort(),
        );
        expect(mainView).toMatchObject({ filteredUnread: 1, unreadByView: { main: 1, team: 1 } });

        const before = (await bob.getEvents()).latestCursor;
        expect(await bob.markFeedReadAll({ view: "team" })).toEqual({
            unread: 1,
            unreadByView: { main: 1, team: 0 },
        });
        expect(await entry(gym, bob, list.id)).toMatchObject({ seenAt: null });
        const events = (await bob.getEvents({ after: before, limit: 1000 })).events;
        expect(events.filter((event) => event.type === "feed.unread.updated")).toMatchObject([
            { payload: { unread: 1, unreadByView: { main: 1, team: 0 } } },
        ]);
        expect(
            await bob.markFeedSeen({ subjects: [{ type: "artifact", id: list.id }] }),
        ).toMatchObject({ unread: 0, unreadByView: { main: 0, team: 0 } });

        const status = async (path: string, init?: RequestInit) =>
            (
                await fetch(new URL(path, gym.daemon.httpUrl), {
                    ...init,
                    headers: {
                        authorization: `Bearer ${tokenFor("bob")}`,
                        "content-type": "application/json",
                    },
                })
            ).status;
        expect(await status("/v0/feed?view=others")).toBe(400);
        expect(await status("/v0/feed?view=main&view=team")).toBe(400);
        expect(
            await status("/v0/feed/read-all", {
                method: "POST",
                body: JSON.stringify({ view: "others" }),
            }),
        ).toBe(400);
        expect(gym.errors).toEqual([]);
    });

    it("decides the view of task entries from before views by the task's owner", async () => {
        const { gym, alice, bob } = await team();
        const task = (await alice.createTask({ name: "Older task" })).task;
        await entry(gym, bob, task.id);
        await entry(gym, alice, task.id);
        await gym.restart({
            whileStopped: async () =>
                await runGymSql(gym.happyHome, [
                    `UPDATE happy_agent_feed_items SET view = NULL, record = json_remove(record, '$.view') WHERE subject_type = 'task'`,
                ]),
        });
        expect(await entry(gym, bob, task.id, (item) => item.view === "team")).toMatchObject({
            seenAt: null,
        });
        expect(await entry(gym, alice, task.id)).toMatchObject({ view: "main" });
        expect(await bob.getFeed()).toMatchObject({ unreadByView: { team: 1 } });
        expect(gym.errors).toEqual([]);
    });

    it("moves a todo Surface's history to the artifact it became", async () => {
        const { gym, bob, aliceId, bobId } = await team();
        const id = "oldshoppinglist000000001";
        const at = Date.now() - 60_000;
        const changeId = "01900000-0000-7000-8000-000000000101";
        const itemId = "01900000-0000-7000-8000-000000000201";
        const surface = {
            id,
            type: "todo",
            name: "Shopping",
            creatorUserId: aliceId,
            chatAgentId: null,
            image: null,
            members: [{ userId: aliceId, joinedAt: at, orderKey: "1" }],
            updatedAt: at,
            version: "01900000-0000-7000-8000-000000000301",
        };
        const change = {
            id: changeId,
            subject: { type: "surface", id },
            latest: { type: "surface.created" },
            clusters: ["team", `surface:${id}`],
            audience: { kind: "everyone" },
            actor: { userId: aliceId, agentId: null },
            occurredAt: at,
        };
        const item = {
            id: itemId,
            reader: bobId,
            version: itemId,
            cursor: changeId,
            subject: change.subject,
            cluster: `surface:${id}`,
            created: true,
            updates: 0,
            actors: [change.actor],
            latest: change.latest,
            firstAt: at,
            lastAt: at,
            seenAt: null,
            view: "main",
        };
        const json = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'`;
        await gym.restart({
            whileStopped: async () =>
                await runGymSql(gym.happyHome, [
                    `INSERT INTO happy_agent_surfaces (key, value_json) VALUES ('surface.${id}', ${json(surface)})`,
                    `DELETE FROM happy_agent_surfaces WHERE key = 'artifact-import'`,
                    `INSERT INTO happy_agent_feed_changes (id, subject_type, subject_id, occurred_at, audience_users, record) VALUES ('${changeId}', 'surface', '${id}', ${String(at)}, NULL, ${json(change)})`,
                    `INSERT INTO happy_agent_feed_change_clusters (cluster, change_id) VALUES ('team', '${changeId}'), ('surface:${id}', '${changeId}')`,
                    `INSERT INTO happy_agent_feed_items (id, reader, subject_type, subject_id, cursor, last_at, seen_at, view, record) VALUES ('${itemId}', '${bobId}', 'surface', '${id}', '${changeId}', ${String(at)}, NULL, 'main', ${json(item)})`,
                ]),
        });
        const moved = await entry(gym, bob, id, (found) => found.subject.type === "artifact");
        expect(moved).toMatchObject({
            id: itemId,
            version: itemId,
            cursor: changeId,
            subject: { type: "artifact", id },
            cluster: "team",
            created: true,
            updates: 0,
            latest: { type: "artifact.created", artifactVersion: 1 },
            seenAt: null,
            view: "main",
        });
        expect((await bob.getArtifact(id)).artifact).toMatchObject({ type: "todo" });
        const peeked = (await bob.peekFeedCluster("team")).entries;
        expect(peeked.find((found) => found.subject.id === id)).toMatchObject({
            subject: { type: "artifact", id },
            cluster: "team",
            latest: { type: "artifact.created", artifactVersion: 1 },
        });
        expect(gym.errors).toEqual([]);
    });
});
