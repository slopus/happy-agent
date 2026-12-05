import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentDatabase,
    type AgentDatabaseFacade,
} from "@slopus/happy-agent-base";
import { sql } from "drizzle-orm";
import type { Context } from "@steve.kite/stdlib";
import { taskOrderKeyBetween } from "../impl/taskOrderKeyBetween.js";

/** 009 runs in the same startup transaction as its ledger entry, before the new journal exists. */
export async function migrateTaskRanks(
    _ctx: Context,
    db: AgentDatabaseFacade<AgentDatabase>,
): Promise<void> {
    const members = await agentDatabaseRows<{ member_id: string }>(
        db,
        sql`SELECT DISTINCT member_id FROM happy_agent_module_task_members`,
    );
    for (const { member_id } of members) {
        // Snapshot the old order before changing it. Read only IDs, one member's list at a time.
        const rows = await agentDatabaseRows<{ task_id: string }>(
            db,
            sql`SELECT task_id FROM happy_agent_module_task_members WHERE member_id = ${member_id}
                ORDER BY order_key COLLATE BINARY, task_id COLLATE BINARY`,
        );
        let rank: string | null = null;
        for (const { task_id } of rows) {
            rank = taskOrderKeyBetween(rank, null);
            await agentDatabaseRun(
                db,
                sql`UPDATE happy_agent_module_task_members SET order_key = ${rank}
                WHERE member_id = ${member_id} AND task_id = ${task_id}`,
            );
        }
    }
}
