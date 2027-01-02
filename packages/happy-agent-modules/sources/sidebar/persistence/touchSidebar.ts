import { agentDatabaseRows } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import type { SidebarOwner } from "../Sidebar.js";
import { SIDEBAR_HEADS_TABLE } from "../SidebarMigrations.js";

const headSchema = Type.Object({ revision: Type.Integer({ minimum: 1 }) });

/**
 * Move a person's revision on because what their layout shows changed, though nothing stored did.
 * Returns the new one, or undefined for someone who has never read their sidebar.
 */
export async function touchSidebar(ctx: Context, owner: SidebarOwner): Promise<number | undefined> {
    const rows = await agentDatabaseRows<unknown>(
        ctx.db,
        sql`UPDATE ${sql.raw(SIDEBAR_HEADS_TABLE)} SET revision = revision + 1
            WHERE owner_id = ${owner} RETURNING revision`,
    );
    if (rows[0] === undefined) return undefined;
    if (!Value.Check(headSchema, rows[0])) throw new Error("A stored sidebar head is invalid.");
    return rows[0].revision;
}
