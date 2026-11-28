import { agentDatabaseRows } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

/**
 * The next todo, document, and calendar Surfaces an earlier daemon stored, in ID order after
 * `after`, selected by type before any head is decoded.
 */
export async function queryContentSurfacesAfter(
    ctx: Context,
    after: string,
    limit: number,
): Promise<readonly { readonly id: string; readonly value: unknown }[]> {
    const rows = await agentDatabaseRows<{ id: string; value_json: string }>(
        ctx.db,
        sql`SELECT substr(key, 9) AS id, value_json FROM happy_agent_surfaces
            WHERE key > ${`surface.${after}`} AND key < 'surface.\uffff'
                AND json_extract(value_json, '$.type') IN ('todo', 'document', 'calendar')
            ORDER BY key LIMIT ${limit}`,
    );
    return rows.map((row) => ({ id: row.id, value: JSON.parse(row.value_json) as unknown }));
}
