import {
    agentDatabaseRun,
    type AgentDatabase,
    type AgentDatabaseFacade,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

export const SIDEBAR_HEADS_TABLE = "happy_agent_sidebar_heads";
export const SIDEBAR_SPACES_TABLE = "happy_agent_sidebar_spaces";
export const SIDEBAR_WIDGETS_TABLE = "happy_agent_sidebar_widgets";
export const SIDEBAR_ENTRIES_TABLE = "happy_agent_sidebar_entries";
export const SIDEBAR_SPLITS_TABLE = "happy_agent_sidebar_splits";
export const SIDEBAR_FOLDERS_TABLE = "happy_agent_sidebar_folders";
export const SIDEBAR_FOLDER_ITEMS_TABLE = "happy_agent_sidebar_folder_items";
export const SIDEBAR_VAULTS_TABLE = "happy_agent_sidebar_vaults";

/**
 * A person has a head once they have read their sidebar; it holds the revision. Everything else
 * hangs off their owner ID. The vaults table remembers which vaults a person was last known to be
 * a member of, since a Surface's event says who its members are and not who just left.
 */
export const sidebarMigrations: readonly AgentModuleMigration[] = [
    [
        "001-sidebar",
        async (_ctx: Context, database: AgentDatabaseFacade<AgentDatabase>): Promise<void> => {
            const statements = [
                sql`CREATE TABLE ${sql.raw(SIDEBAR_HEADS_TABLE)} (
                    owner_id TEXT PRIMARY KEY,
                    revision INTEGER NOT NULL
                )`,
                sql`CREATE TABLE ${sql.raw(SIDEBAR_SPACES_TABLE)} (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    order_key TEXT NOT NULL,
                    mutation_id TEXT
                )`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_SPACES_TABLE}_owner`)}
                    ON ${sql.raw(SIDEBAR_SPACES_TABLE)} (owner_id)`,
                sql`CREATE TABLE ${sql.raw(SIDEBAR_WIDGETS_TABLE)} (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    space_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    order_key TEXT NOT NULL,
                    mutation_id TEXT
                )`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_WIDGETS_TABLE}_owner`)}
                    ON ${sql.raw(SIDEBAR_WIDGETS_TABLE)} (owner_id)`,
                sql`CREATE TABLE ${sql.raw(SIDEBAR_ENTRIES_TABLE)} (
                    space_id TEXT NOT NULL,
                    item TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    widget_id TEXT,
                    order_key TEXT NOT NULL,
                    hidden INTEGER NOT NULL,
                    PRIMARY KEY (space_id, item)
                )`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_ENTRIES_TABLE}_owner`)}
                    ON ${sql.raw(SIDEBAR_ENTRIES_TABLE)} (owner_id)`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_ENTRIES_TABLE}_item`)}
                    ON ${sql.raw(SIDEBAR_ENTRIES_TABLE)} (item)`,
                sql`CREATE TABLE ${sql.raw(SIDEBAR_SPLITS_TABLE)} (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    space_id TEXT NOT NULL,
                    leading_item TEXT NOT NULL,
                    trailing_item TEXT NOT NULL,
                    ratio REAL NOT NULL,
                    mutation_id TEXT
                )`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_SPLITS_TABLE}_owner`)}
                    ON ${sql.raw(SIDEBAR_SPLITS_TABLE)} (owner_id)`,
                sql`CREATE TABLE ${sql.raw(SIDEBAR_FOLDERS_TABLE)} (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    mutation_id TEXT
                )`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_FOLDERS_TABLE}_owner`)}
                    ON ${sql.raw(SIDEBAR_FOLDERS_TABLE)} (owner_id)`,
                sql`CREATE TABLE ${sql.raw(SIDEBAR_FOLDER_ITEMS_TABLE)} (
                    folder_id TEXT NOT NULL,
                    item TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    order_key TEXT NOT NULL,
                    PRIMARY KEY (folder_id, item)
                )`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_FOLDER_ITEMS_TABLE}_owner`)}
                    ON ${sql.raw(SIDEBAR_FOLDER_ITEMS_TABLE)} (owner_id)`,
                sql`CREATE INDEX ${sql.raw(`${SIDEBAR_FOLDER_ITEMS_TABLE}_item`)}
                    ON ${sql.raw(SIDEBAR_FOLDER_ITEMS_TABLE)} (item)`,
                sql`CREATE TABLE ${sql.raw(SIDEBAR_VAULTS_TABLE)} (
                    owner_id TEXT NOT NULL,
                    vault_id TEXT NOT NULL,
                    PRIMARY KEY (owner_id, vault_id)
                )`,
            ];
            for (const statement of statements) await agentDatabaseRun(database, statement);
        },
    ],
];
