import { agentDatabaseRows } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import { sidebarOwnerSchema, type SidebarOwner } from "../Sidebar.js";
import {
    SIDEBAR_ENTRIES_TABLE,
    SIDEBAR_FOLDER_ITEMS_TABLE,
    SIDEBAR_HEADS_TABLE,
    SIDEBAR_SPLITS_TABLE,
} from "../SidebarMigrations.js";

const ownersSchema = Type.Array(Type.Object({ owner_id: sidebarOwnerSchema }));

/** Everyone who has read their sidebar, or only those whose layout names `item` anywhere. */
export async function querySidebarOwners(
    ctx: Context,
    item?: string,
): Promise<readonly SidebarOwner[]> {
    const rows = await agentDatabaseRows<unknown>(
        ctx.db,
        item === undefined
            ? sql`SELECT owner_id FROM ${sql.raw(SIDEBAR_HEADS_TABLE)} ORDER BY owner_id`
            : sql`SELECT owner_id FROM ${sql.raw(SIDEBAR_ENTRIES_TABLE)} WHERE item = ${item}
                UNION SELECT owner_id FROM ${sql.raw(SIDEBAR_FOLDER_ITEMS_TABLE)}
                    WHERE item = ${item}
                UNION SELECT owner_id FROM ${sql.raw(SIDEBAR_SPLITS_TABLE)}
                    WHERE leading_item = ${item} OR trailing_item = ${item}
                ORDER BY owner_id`,
    );
    if (!Value.Check(ownersSchema, rows)) throw new Error("A stored sidebar owner is invalid.");
    return rows.map((row) => row.owner_id);
}
