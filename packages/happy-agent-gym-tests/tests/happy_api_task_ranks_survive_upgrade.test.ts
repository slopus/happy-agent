import { createAgentGym, runGymSql } from "@slopus/happy-agent-gym";
import { expect, it } from "vitest";
import { surfaceTeamClients } from "./support/surfaceTeamClients.js";

it("upgrades each member's task order and resyncs an old cursor before concurrent drops", async () => {
    const { gym, alice, aliceId, bob } = await surfaceTeamClients();
    try {
        const ids: string[] = [];
        for (const name of ["Anchor", "Right", "First drop", "Second drop"]) {
            ids.push((await alice.createTask({ name })).task.id);
        }
        const [anchor, right, first, second] = ids as [string, string, string, string];
        const oldCursor = (await alice.getDesktopBootstrap()).cursor;
        await gym.restart({
            whileStopped: async () => {
                await runGymSql(gym.happyHome, [
                    "DELETE FROM happy_agent_migrations WHERE module_key='tasks' AND migration_key='009-task-base62-ranks'",
                    `UPDATE happy_agent_module_task_members SET order_key = CASE WHEN member_id = '${aliceId}' THEN
                      CASE task_id WHEN '${anchor}' THEN '${"0".repeat(60)}9847' WHEN '${right}' THEN '${"0".repeat(60)}9848' ELSE '5' END
                      ELSE CASE task_id WHEN '${right}' THEN '1' WHEN '${anchor}' THEN '2' ELSE '3' END END`,
                ]);
            },
        });
        await expect(alice.getEvents({ after: oldCursor })).rejects.toMatchObject({
            status: 409,
            code: "cursor_unavailable",
        });
        const before = (await alice.getDesktopBootstrap()).taskMemberships!;
        const other = (await bob.getDesktopBootstrap()).taskMemberships!;
        expect(before.map((m) => m.taskId)).toEqual([anchor, right, ...[first, second].sort()]);
        expect(other.map((m) => m.taskId)).toEqual([right, anchor, ...[first, second].sort()]);
        for (const row of [...before, ...other])
            expect(row.orderKey).toMatch(/^[A-Za-z][0-9A-Za-z]+$/);
        await Promise.all([
            alice.reorderTask(first, { afterId: anchor }),
            alice.reorderTask(second, { afterId: anchor }),
        ]);
        const { memberships } = await alice.listTasks();
        expect(memberships[0]).toEqual(before[0]);
        expect(memberships[3]).toEqual(before[1]);
        expect(
            memberships
                .slice(1, 3)
                .map((m) => m.taskId)
                .sort(),
        ).toEqual([first, second].sort());
        expect(new Set(memberships.map((m) => m.orderKey)).size).toBe(4);
        await gym.restart();
        expect((await alice.listTasks()).memberships).toEqual(memberships);
        expect((await bob.listTasks()).memberships).toEqual(other);
    } finally {
        await gym.dispose();
    }
}, 30_000);

it("stores a task rank longer than 64 characters after repeated drops in one gap", async () => {
    const gym = await createAgentGym();
    try {
        const create = async (name: string) => (await gym.client.createTask({ name })).task.id;
        const first = await create("First");
        const second = await create("Second");
        const anchor = await create("Anchor");
        for (let i = 0; i < 420; i++) {
            await gym.client.reorderTask(i % 2 ? second : first, { afterId: anchor });
        }
        const { memberships } = await gym.client.listTasks();
        expect(memberships.map((row) => row.taskId)).toEqual([anchor, second, first]);
        expect(memberships[1]!.orderKey.length).toBeGreaterThan(64);
        await gym.restart();
        expect((await gym.client.listTasks()).memberships).toEqual(memberships);
    } finally {
        await gym.dispose();
    }
}, 30_000);
