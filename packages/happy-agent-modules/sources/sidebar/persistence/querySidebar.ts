import { agentDatabaseRows } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { type TSchema, type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { sql, type SQL } from "drizzle-orm";

import {
    storedSidebarEntrySchema,
    storedSidebarFolderItemSchema,
    storedSidebarFolderSchema,
    storedSidebarSpaceSchema,
    storedSidebarSplitSchema,
    storedSidebarWidgetSchema,
    type SidebarOwner,
    type StoredSidebar,
} from "../Sidebar.js";
import {
    SIDEBAR_ENTRIES_TABLE,
    SIDEBAR_FOLDER_ITEMS_TABLE,
    SIDEBAR_FOLDERS_TABLE,
    SIDEBAR_HEADS_TABLE,
    SIDEBAR_SPACES_TABLE,
    SIDEBAR_SPLITS_TABLE,
    SIDEBAR_WIDGETS_TABLE,
} from "../SidebarMigrations.js";

const headSchema = Type.Object({ revision: Type.Integer({ minimum: 1 }) });
/** SQLite has no booleans: an entry's `hidden` is stored as 0 or 1. */
const entryRowSchema = Type.Object({
    ...storedSidebarEntrySchema.properties,
    hidden: Type.Integer({ minimum: 0, maximum: 1 }),
});

/** Everything kept of one person's layout, or undefined when they never read it. */
export async function querySidebar(
    ctx: Context,
    owner: SidebarOwner,
): Promise<StoredSidebar | undefined> {
    const [head] = await queryRows(
        ctx,
        headSchema,
        sql`SELECT revision FROM ${sql.raw(SIDEBAR_HEADS_TABLE)} WHERE owner_id = ${owner}`,
    );
    if (head === undefined) return undefined;
    const entries = await queryRows(
        ctx,
        entryRowSchema,
        sql`SELECT space_id AS spaceId, item, widget_id AS widgetId, order_key AS orderKey, hidden
            FROM ${sql.raw(SIDEBAR_ENTRIES_TABLE)} WHERE owner_id = ${owner}`,
    );
    return {
        revision: head.revision,
        spaces: await queryRows(
            ctx,
            storedSidebarSpaceSchema,
            sql`SELECT id, name, order_key AS orderKey, mutation_id AS mutationId
                FROM ${sql.raw(SIDEBAR_SPACES_TABLE)} WHERE owner_id = ${owner}`,
        ),
        widgets: await queryRows(
            ctx,
            storedSidebarWidgetSchema,
            sql`SELECT id, space_id AS spaceId, kind, order_key AS orderKey,
                    mutation_id AS mutationId
                FROM ${sql.raw(SIDEBAR_WIDGETS_TABLE)} WHERE owner_id = ${owner}`,
        ),
        entries: entries.map((entry) => ({ ...entry, hidden: entry.hidden === 1 })),
        splits: await queryRows(
            ctx,
            storedSidebarSplitSchema,
            sql`SELECT id, space_id AS spaceId, leading_item AS leading, trailing_item AS trailing,
                    ratio, mutation_id AS mutationId
                FROM ${sql.raw(SIDEBAR_SPLITS_TABLE)} WHERE owner_id = ${owner}`,
        ),
        folders: await queryRows(
            ctx,
            storedSidebarFolderSchema,
            sql`SELECT id, name, revision, mutation_id AS mutationId
                FROM ${sql.raw(SIDEBAR_FOLDERS_TABLE)} WHERE owner_id = ${owner}`,
        ),
        folderItems: await queryRows(
            ctx,
            storedSidebarFolderItemSchema,
            sql`SELECT folder_id AS folderId, item, order_key AS orderKey
                FROM ${sql.raw(SIDEBAR_FOLDER_ITEMS_TABLE)} WHERE owner_id = ${owner}`,
        ),
    };
}

async function queryRows<Schema extends TSchema>(
    ctx: Context,
    schema: Schema,
    query: SQL,
): Promise<Static<Schema>[]> {
    const rows = await agentDatabaseRows<unknown>(ctx.db, query);
    return rows.map((row) => {
        // A driver's row may carry more than its columns; only these are the layout.
        const clean = Value.Clean(schema, { ...(row as object) });
        if (!Value.Check(schema, clean)) throw new Error("A stored sidebar layout is invalid.");
        return clean as Static<Schema>;
    });
}
