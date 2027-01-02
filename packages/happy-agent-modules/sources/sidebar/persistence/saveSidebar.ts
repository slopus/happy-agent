import { agentDatabaseRun } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql, type SQL } from "drizzle-orm";

import type { SidebarOwner, StoredSidebar } from "../Sidebar.js";
import {
    SIDEBAR_ENTRIES_TABLE,
    SIDEBAR_FOLDER_ITEMS_TABLE,
    SIDEBAR_FOLDERS_TABLE,
    SIDEBAR_HEADS_TABLE,
    SIDEBAR_SPACES_TABLE,
    SIDEBAR_SPLITS_TABLE,
    SIDEBAR_WIDGETS_TABLE,
} from "../SidebarMigrations.js";

/**
 * Write what differs between two states of one person's layout, `before` undefined when they had
 * none. Returns the layout as stored, one revision on, or undefined when nothing differs.
 */
export async function saveSidebar(
    ctx: Context,
    owner: SidebarOwner,
    before: StoredSidebar | undefined,
    after: StoredSidebar,
): Promise<StoredSidebar | undefined> {
    // A folder's own revision moves on when its name or its items do.
    const folders = after.folders.map((folder) => {
        const old = before?.folders.find(({ id }) => id === folder.id);
        return old !== undefined && contents(before!, folder.id) !== contents(after, folder.id)
            ? { ...folder, revision: old.revision + 1 }
            : folder;
    });
    const next = { ...after, folders, revision: (before?.revision ?? 0) + 1 };
    const statements = [
        ...changes(before?.spaces, next.spaces, ({ id }) => id, {
            remove: ({ id }) => sql`DELETE FROM ${sql.raw(SIDEBAR_SPACES_TABLE)} WHERE id = ${id}`,
            write: (row) => sql`INSERT OR REPLACE INTO ${sql.raw(SIDEBAR_SPACES_TABLE)}
                (id, owner_id, name, order_key, mutation_id)
                VALUES (${row.id}, ${owner}, ${row.name}, ${row.orderKey}, ${row.mutationId})`,
        }),
        ...changes(before?.widgets, next.widgets, ({ id }) => id, {
            remove: ({ id }) => sql`DELETE FROM ${sql.raw(SIDEBAR_WIDGETS_TABLE)} WHERE id = ${id}`,
            write: (row) => sql`INSERT OR REPLACE INTO ${sql.raw(SIDEBAR_WIDGETS_TABLE)}
                (id, owner_id, space_id, kind, order_key, mutation_id)
                VALUES (${row.id}, ${owner}, ${row.spaceId}, ${row.kind}, ${row.orderKey},
                    ${row.mutationId})`,
        }),
        ...changes(before?.entries, next.entries, (row) => `${row.spaceId} ${row.item}`, {
            remove: (row) => sql`DELETE FROM ${sql.raw(SIDEBAR_ENTRIES_TABLE)}
                WHERE space_id = ${row.spaceId} AND item = ${row.item}`,
            write: (row) => sql`INSERT OR REPLACE INTO ${sql.raw(SIDEBAR_ENTRIES_TABLE)}
                (space_id, item, owner_id, widget_id, order_key, hidden)
                VALUES (${row.spaceId}, ${row.item}, ${owner}, ${row.widgetId}, ${row.orderKey},
                    ${row.hidden ? 1 : 0})`,
        }),
        ...changes(before?.splits, next.splits, ({ id }) => id, {
            remove: ({ id }) => sql`DELETE FROM ${sql.raw(SIDEBAR_SPLITS_TABLE)} WHERE id = ${id}`,
            write: (row) => sql`INSERT OR REPLACE INTO ${sql.raw(SIDEBAR_SPLITS_TABLE)}
                (id, owner_id, space_id, leading_item, trailing_item, ratio, mutation_id)
                VALUES (${row.id}, ${owner}, ${row.spaceId}, ${row.leading}, ${row.trailing},
                    ${row.ratio}, ${row.mutationId})`,
        }),
        ...changes(before?.folders, next.folders, ({ id }) => id, {
            remove: ({ id }) => sql`DELETE FROM ${sql.raw(SIDEBAR_FOLDERS_TABLE)} WHERE id = ${id}`,
            write: (row) => sql`INSERT OR REPLACE INTO ${sql.raw(SIDEBAR_FOLDERS_TABLE)}
                (id, owner_id, name, revision, mutation_id)
                VALUES (${row.id}, ${owner}, ${row.name}, ${row.revision}, ${row.mutationId})`,
        }),
        ...changes(before?.folderItems, next.folderItems, (row) => `${row.folderId} ${row.item}`, {
            remove: (row) => sql`DELETE FROM ${sql.raw(SIDEBAR_FOLDER_ITEMS_TABLE)}
                WHERE folder_id = ${row.folderId} AND item = ${row.item}`,
            write: (row) => sql`INSERT OR REPLACE INTO ${sql.raw(SIDEBAR_FOLDER_ITEMS_TABLE)}
                (folder_id, item, owner_id, order_key)
                VALUES (${row.folderId}, ${row.item}, ${owner}, ${row.orderKey})`,
        }),
    ];
    if (statements.length === 0) return undefined;
    for (const statement of statements) await agentDatabaseRun(ctx.db, statement);
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT OR REPLACE INTO ${sql.raw(SIDEBAR_HEADS_TABLE)} (owner_id, revision)
            VALUES (${owner}, ${next.revision})`,
    );
    return next;
}

/** What to write so that the rows of `before` become those of `after`, removals first. */
function changes<Row extends object>(
    before: readonly Row[] = [],
    after: readonly Row[],
    key: (row: Row) => string,
    statement: { remove: (row: Row) => SQL; write: (row: Row) => SQL },
): SQL[] {
    const old = new Map(before.map((row) => [key(row), row]));
    const kept = new Set(after.map(key));
    return [
        ...before.filter((row) => !kept.has(key(row))).map(statement.remove),
        ...after
            .filter((row) => {
                const was = old.get(key(row));
                return was === undefined || !same(was, row);
            })
            .map(statement.write),
    ];
}

function same(left: object, right: object): boolean {
    const other = right as Record<string, unknown>;
    return Object.entries(left).every(([field, value]) => other[field] === value);
}

function contents(sidebar: StoredSidebar, folderId: string): string {
    return JSON.stringify([
        sidebar.folders.find(({ id }) => id === folderId)?.name,
        sidebar.folderItems
            .filter((held) => held.folderId === folderId)
            .map(({ item, orderKey }) => `${item} ${orderKey}`)
            .sort(),
    ]);
}
