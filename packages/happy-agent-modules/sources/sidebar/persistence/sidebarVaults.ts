import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import { sidebarOwnerSchema, type SidebarOwner } from "../Sidebar.js";
import { SIDEBAR_VAULTS_TABLE } from "../SidebarMigrations.js";

const ownersSchema = Type.Array(Type.Object({ owner_id: sidebarOwnerSchema }));

/** Who was last known to be a member of the vault, among those who have read their sidebar. */
export async function querySidebarVaultMembers(
    ctx: Context,
    vaultId: string,
): Promise<readonly SidebarOwner[]> {
    const rows = await agentDatabaseRows<unknown>(
        ctx.db,
        sql`SELECT owner_id FROM ${sql.raw(SIDEBAR_VAULTS_TABLE)} WHERE vault_id = ${vaultId}`,
    );
    if (!Value.Check(ownersSchema, rows)) throw new Error("A stored sidebar owner is invalid.");
    return rows.map((row) => row.owner_id);
}

export async function saveSidebarVault(
    ctx: Context,
    owner: SidebarOwner,
    vaultId: string,
): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT OR IGNORE INTO ${sql.raw(SIDEBAR_VAULTS_TABLE)} (owner_id, vault_id)
            VALUES (${owner}, ${vaultId})`,
    );
}

export async function deleteSidebarVault(
    ctx: Context,
    owner: SidebarOwner,
    vaultId: string,
): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM ${sql.raw(SIDEBAR_VAULTS_TABLE)}
            WHERE owner_id = ${owner} AND vault_id = ${vaultId}`,
    );
}
