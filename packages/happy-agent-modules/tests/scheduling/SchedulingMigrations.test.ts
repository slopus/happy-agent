import { createClient, type Client } from "@libsql/client";
import { AgentStorage, type AgentModule } from "@slopus/happy-agent-base";
import { createRootContext } from "@steve.kite/stdlib";
import { drizzle } from "drizzle-orm/libsql";
import { describe, expect, it } from "vitest";

import { schedulingMigrations } from "../../sources/scheduling/SqliteSchedulingStorage.js";

const TIMERS_MIGRATION = "006-timers-replace-scheduled-messages";

/** The scheduling tables and indexes, as SQLite describes them. */
async function schedulingSchema(client: Client): Promise<unknown[]> {
    const result = await client.execute(
        `SELECT type, name, tbl_name FROM sqlite_master
            WHERE name LIKE 'happy_scheduling_%' ORDER BY type, name`,
    );
    return result.rows.map((row) => ({ ...row }));
}

/** Each scheduling table's columns and each index's keys, which the schema names alone omit. */
async function schedulingShape(client: Client): Promise<unknown[]> {
    const shape: unknown[] = [];
    for (const entry of await schedulingSchema(client)) {
        const { type, name } = entry as { type: string; name: string };
        const pragma = type === "table" ? "table_info" : "index_xinfo";
        const result = await client.execute(`PRAGMA ${pragma}(${name})`);
        shape.push({ name, columns: result.rows.map((row) => ({ ...row })) });
    }
    return shape;
}

async function ledger(client: Client): Promise<unknown[]> {
    const result = await client.execute(
        `SELECT migration_key FROM happy_agent_migrations
            WHERE module_key = 'scheduling' ORDER BY position`,
    );
    return result.rows.map((row) => row.migration_key);
}

/** Migrate a fresh database, or one a build that stopped at `appliedThrough` already migrated. */
async function migrated(appliedThrough?: string): Promise<Client> {
    const client = createClient({ url: ":memory:" });
    const storage = new AgentStorage({
        database: drizzle(client),
        acquireLock: async () => ({ release: async () => {} }),
    });
    const ctx = createRootContext();
    if (appliedThrough !== undefined) {
        const end = schedulingMigrations.findIndex(([key]) => key === appliedThrough) + 1;
        await storage.migrate(ctx, [
            { name: "scheduling", migrations: schedulingMigrations.slice(0, end) },
        ]);
        if (appliedThrough === TIMERS_MIGRATION) {
            await client.execute(
                `INSERT INTO happy_scheduling_timers (id, agent_id, due_at, status, timer_json)
                    VALUES ('timer', 'agent', 5000, 'pending', '{}')`,
            );
        }
    }
    const scheduling = {
        name: "scheduling",
        migrations: schedulingMigrations,
    } satisfies AgentModule;
    await storage.migrate(ctx, [scheduling]);
    await storage.migrate(ctx, [scheduling]);
    return client;
}

describe("scheduling migrations", () => {
    it("leave a fresh database with scheduled messages and no timers", async () => {
        const client = await migrated();
        expect(await schedulingSchema(client)).toEqual([
            {
                type: "index",
                name: "happy_scheduling_schedules_due",
                tbl_name: "happy_scheduling_schedules",
            },
            {
                type: "index",
                name: "happy_scheduling_schedules_sender",
                tbl_name: "happy_scheduling_schedules",
            },
            {
                type: "index",
                name: "happy_scheduling_schedules_target",
                tbl_name: "happy_scheduling_schedules",
            },
            {
                type: "index",
                name: "happy_scheduling_waits_active",
                tbl_name: "happy_scheduling_waits",
            },
            {
                type: "index",
                name: "happy_scheduling_waits_agent",
                tbl_name: "happy_scheduling_waits",
            },
            {
                type: "table",
                name: "happy_scheduling_schedules",
                tbl_name: "happy_scheduling_schedules",
            },
            { type: "table", name: "happy_scheduling_waits", tbl_name: "happy_scheduling_waits" },
        ]);
        expect(await ledger(client)).toEqual(schedulingMigrations.map(([key]) => key));
        client.close();
    });

    it.each(["005-scheduling-active-wait-index", TIMERS_MIGRATION])(
        "bring a database migrated through %s to the same schema",
        async (appliedThrough) => {
            const fresh = await migrated();
            const client = await migrated(appliedThrough);
            expect(await schedulingShape(client)).toEqual(await schedulingShape(fresh));
            expect(await ledger(client)).toEqual(schedulingMigrations.map(([key]) => key));
            const schedules = await client.execute("SELECT * FROM happy_scheduling_schedules");
            expect(schedules.rows).toEqual([]);
            fresh.close();
            client.close();
        },
    );
});
