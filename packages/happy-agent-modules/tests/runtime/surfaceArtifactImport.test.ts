import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    AgentProviders,
    agentDatabaseRows,
    agentDatabaseRun,
    withAgentDatabase,
} from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    startHappyAgentRuntime,
    type HappyAgentRuntime,
} from "../../sources/runtime/startHappyAgentRuntime.js";
import { ScriptedProvider } from "../support/ScriptedProvider.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "sai-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    let runtime: HappyAgentRuntime | undefined;
    const start = async () => {
        const providers = new AgentProviders();
        providers.add("gym", new ScriptedProvider([]), "codex");
        runtime = await startHappyAgentRuntime({
            happyHome: join(root, ".happy"),
            inference: {
                providers,
                models: [
                    {
                        id: "gym/model",
                        providerId: "gym",
                        name: "Gym",
                        defaultEffort: "medium",
                        effortLevels: ["medium"],
                    },
                ],
            },
        });
        const ctx = withAgentDatabase(runtime.ctx.named("test.surface-import"), runtime.database);
        return { runtime, ctx };
    };
    cleanups.push(async () => {
        await runtime?.close();
    });
    return {
        ...(await start()),
        restart: async () => {
            await runtime?.close();
            return start();
        },
    };
}

const IDS = {
    todo: "oldtodosurface0000000001",
    document: "olddocsurface00000000001",
    calendar: "oldcalsurface00000000001",
};

function head(type: string, id: string, overrides: Record<string, unknown> = {}) {
    return {
        id,
        type,
        name: `Old ${type}`,
        creatorUserId: null,
        chatAgentId: null,
        image: null,
        members: [{ userId: null, joinedAt: 1_000, orderKey: "1" }],
        updatedAt: 9_000,
        version: "01890a5d-ac96-774b-bcce-b302099a8057",
        ...overrides,
    };
}

async function rowsOf(ctx: Context, prefix: string) {
    return await agentDatabaseRows<{ key: string; value_json: string }>(
        ctx.db,
        sql`SELECT key, value_json FROM happy_agent_surfaces WHERE key >= ${prefix} AND key < ${prefix + "\uffff"} ORDER BY key`,
    );
}

describe("Surfaces an earlier daemon stored", () => {
    it("become artifacts of the same ID on start, once, copying and never rewriting", async () => {
        let { runtime, ctx, restart } = await fixture();
        const monitor = await runtime.modules.surfaces.create(
            ctx,
            { type: "system_monitor", name: "Host" },
            null,
        );
        const image = { data: "aGVsbG8=", etag: "image-etag", thumbhash: "thumb" };
        const heads = [
            head("todo", IDS.todo, { image: { thumbhash: "thumb" } }),
            head("document", IDS.document, {
                members: [{ userId: null, joinedAt: 4_000, orderKey: "2" }],
            }),
            head("calendar", IDS.calendar),
        ];
        const todo = {
            id: "oldtodo1",
            surfaceId: IDS.todo,
            text: "Kept",
            status: "active",
            orderKey: "5",
            authorUserId: null,
            completedAt: null,
            deletedAt: null,
            createdAt: 2_000,
            updatedAt: 2_000,
            version: "01890a5d-ac96-774b-bcce-b302099a8058",
        };
        const document = {
            authorUserId: null,
            createdAt: 4_000,
            lastEditorUserId: null,
            surfaceId: IDS.document,
            text: "# Plan\n\nShip it.\n",
            updatedAt: 5_000,
            version: "01890a5d-ac96-774b-bcce-b302099a8059",
        };
        const seeded: [string, unknown][] = [
            ...heads.map((value): [string, unknown] => [`surface.${value.id}`, value]),
            [`image.${IDS.todo}`, image],
            [`todo.${IDS.todo}.${todo.id}`, todo],
            [`document.${IDS.document}`, document],
        ];
        for (const [key, value] of seeded)
            await agentDatabaseRun(
                ctx.db,
                sql`INSERT INTO happy_agent_surfaces(key,value_json) VALUES (${key},${JSON.stringify(value)})`,
            );
        // The earlier daemon never ran the import, so it has no record of reaching the end.
        await agentDatabaseRun(
            ctx.db,
            sql`DELETE FROM happy_agent_surfaces WHERE key = 'artifact-import'`,
        );
        const before = await rowsOf(ctx, "surface.");

        ({ runtime, ctx } = await restart());
        const { artifacts, surfaces } = runtime.modules;
        await vi.waitFor(
            async () => expect((await artifacts.list(ctx)).artifacts).toHaveLength(3),
            { timeout: 20_000 },
        );
        const byId = new Map((await artifacts.list(ctx)).artifacts.map((a) => [a.id, a]));
        expect(byId.get(IDS.todo)).toMatchObject({
            type: "todo",
            title: "Old todo",
            createdAt: 1_000,
            createdBy: { kind: "user" },
            image: { thumbhash: "thumb" },
        });
        expect(byId.get(IDS.document)).toMatchObject({
            type: "rich_document",
            title: "Old document",
            createdAt: 4_000,
        });
        expect(byId.get(IDS.calendar)).toMatchObject({ type: "calendar", title: "Old calendar" });
        expect(await artifacts.image(ctx, IDS.todo)).toEqual(image);
        expect(await artifacts.image(ctx, IDS.document)).toBeUndefined();

        // The content stays where it was and answers for the artifact.
        expect(await surfaces.listTodos(ctx, IDS.todo)).toMatchObject([
            { id: todo.id, text: "Kept", artifactId: IDS.todo },
        ]);
        expect((await surfaces.document(ctx, IDS.document)).document.text).toContain("Ship it.");
        expect(
            await surfaces.listCalendar(ctx, IDS.calendar, {
                from: 0,
                to: 86_400_000,
                timeZone: "UTC",
            }),
        ).toMatchObject({ occurrences: [] });

        // Nothing else moved, and the stored Surfaces are exactly as they were.
        expect(byId.has(monitor.id)).toBe(false);
        expect(await rowsOf(ctx, "surface.")).toEqual(before);
        expect(await surfaces.list(ctx)).toEqual([monitor]);

        // A deleted artifact stays deleted: the import does not run again.
        await artifacts.delete(ctx, { artifactId: IDS.todo, author: { kind: "user" } });
        ({ runtime, ctx } = await restart());
        expect(
            (await runtime.modules.artifacts.list(ctx)).artifacts.map((artifact) => artifact.id),
        ).not.toContain(IDS.todo);
    }, 30_000);

    it("are dated by the Feed's record of their creation when it still holds one", async () => {
        let { runtime, ctx, restart } = await fixture();
        // A team Surface with no creator joins nobody, so only the Feed knows when it was made.
        const surface = head("todo", IDS.todo, { members: [], updatedAt: 9_000 });
        const changeId = "01900000-0000-7000-8000-000000000001";
        const change = {
            id: changeId,
            subject: { type: "surface", id: IDS.todo },
            latest: { type: "surface.created" },
            clusters: ["team", `surface:${IDS.todo}`],
            audience: { kind: "everyone" },
            actor: { userId: null, agentId: null },
            occurredAt: 3_000,
        };
        await agentDatabaseRun(
            ctx.db,
            sql`INSERT INTO happy_agent_surfaces(key,value_json) VALUES (${`surface.${IDS.todo}`},${JSON.stringify(surface)})`,
        );
        await agentDatabaseRun(
            ctx.db,
            sql`INSERT INTO happy_agent_feed_changes (id, subject_type, subject_id, occurred_at, audience_users, record)
                VALUES (${changeId}, 'surface', ${IDS.todo}, 3000, NULL, ${JSON.stringify(change)})`,
        );
        await agentDatabaseRun(
            ctx.db,
            sql`DELETE FROM happy_agent_surfaces WHERE key = 'artifact-import'`,
        );

        ({ runtime, ctx } = await restart());
        const { artifacts } = runtime.modules;
        const artifact = await vi.waitFor(
            async () => {
                const found = await artifacts.get(ctx, IDS.todo);
                expect(found).toBeDefined();
                return found!;
            },
            { timeout: 20_000 },
        );
        expect(artifact).toMatchObject({ createdAt: 3_000, updatedAt: 3_000 });
        expect(await artifacts.getVersion(ctx, IDS.todo, 1)).toMatchObject({ createdAt: 3_000 });
    }, 30_000);
});
