import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import { feedChangeSchema, feedItemRecordSchema, type FeedChangeLatest } from "../FeedRecords.js";

/**
 * Make every retained change and entry about a todo, document, or calendar Surface one about the
 * artifact of the same ID: its creation becomes the artifact's first version, and its own
 * cluster becomes `team`, the cluster of an artifact with no source. Entries keep their identity,
 * cursor, counts, actors, times, and whether they were seen. Returns when the log says the
 * Surface was created, if it still holds that change.
 */
export async function moveFeedSurfaceToArtifact(
    ctx: Context,
    id: string,
): Promise<number | undefined> {
    const own = `surface:${id}`;
    const clusters = (names: readonly string[]) => [
        ...new Set(names.map((name) => (name === own ? "team" : name))),
    ];
    const changes = await agentDatabaseRows<{ record: string }>(
        ctx.db,
        sql`SELECT record FROM happy_agent_feed_changes
            WHERE subject_type = 'surface' AND subject_id = ${id}`,
    );
    let createdAt: number | undefined;
    for (const row of changes) {
        const change = Value.Parse(feedChangeSchema, JSON.parse(row.record));
        if (change.latest.type === "surface.created") createdAt = change.occurredAt;
        const moved = {
            ...change,
            subject: { type: "artifact", id },
            latest: movedLatest(change.latest),
            clusters: clusters(change.clusters),
        };
        await agentDatabaseRun(
            ctx.db,
            sql`UPDATE happy_agent_feed_changes SET subject_type = 'artifact',
                record = ${JSON.stringify(moved)} WHERE id = ${change.id}`,
        );
        await agentDatabaseRun(
            ctx.db,
            sql`INSERT OR IGNORE INTO happy_agent_feed_change_clusters (cluster, change_id)
                VALUES ('team', ${change.id})`,
        );
        await agentDatabaseRun(
            ctx.db,
            sql`DELETE FROM happy_agent_feed_change_clusters
                WHERE cluster = ${own} AND change_id = ${change.id}`,
        );
    }
    const items = await agentDatabaseRows<{ record: string }>(
        ctx.db,
        sql`SELECT record FROM happy_agent_feed_items
            WHERE subject_type = 'surface' AND subject_id = ${id}`,
    );
    for (const row of items) {
        const item = Value.Parse(feedItemRecordSchema, JSON.parse(row.record));
        const moved = {
            ...item,
            subject: { type: "artifact", id },
            cluster: item.cluster === own ? "team" : item.cluster,
            latest: movedLatest(item.latest),
        };
        await agentDatabaseRun(
            ctx.db,
            sql`UPDATE happy_agent_feed_items SET subject_type = 'artifact',
                record = ${JSON.stringify(moved)} WHERE id = ${item.id}`,
        );
    }
    return createdAt;
}

/** A Surface's creation is its artifact's first version; its content's changes stay as they are. */
function movedLatest<Latest extends { readonly type: string }>(
    latest: Latest,
): Latest | FeedChangeLatest {
    return latest.type === "surface.created"
        ? { type: "artifact.created", artifactVersion: 1 }
        : latest;
}
