import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

/** Tasks some reader holds an entry for whose view is not decided yet, at most `limit`. */
export async function queryFeedTasksWithoutView(
    ctx: Context,
    limit: number,
): Promise<readonly string[]> {
    const rows = await agentDatabaseRows<{ subject_id: string }>(
        ctx.db,
        sql`SELECT DISTINCT subject_id FROM happy_agent_feed_items
            WHERE subject_type = 'task' AND view IS NULL ORDER BY subject_id LIMIT ${limit}`,
    );
    return rows.map((row) => row.subject_id);
}

/** Decide the view of a task's undecided entries: Main for its owner, Team for everyone else. */
export async function decideFeedTaskViews(
    ctx: Context,
    taskId: string,
    ownerUserId: string | null,
): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`UPDATE happy_agent_feed_items
            SET view = CASE WHEN reader = ${ownerUserId} THEN 'main' ELSE 'team' END,
                record = json_set(record, '$.view',
                    CASE WHEN reader = ${ownerUserId} THEN 'main' ELSE 'team' END)
            WHERE subject_type = 'task' AND subject_id = ${taskId} AND view IS NULL`,
    );
}
