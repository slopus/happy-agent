import { agentDatabaseRun, type AgentModuleMigration } from "@slopus/happy-agent-base";
import { sql } from "drizzle-orm";

const WORKFLOW_RUNS_TABLE = "happy_agent_module_workflow_runs";
const WORKFLOW_LOGS_TABLE = "happy_agent_module_workflow_logs";
const WORKFLOW_RECEIPTS_TABLE = "happy_agent_module_workflow_receipts";
const WORKFLOW_PROOFS_TABLE = "happy_agent_module_workflow_proofs";
const WORKFLOW_CHECKPOINTS_TABLE = "happy_agent_module_workflow_checkpoints";
const WORKFLOW_AGENT_CALLS_TABLE = "happy_agent_module_workflow_agent_calls";
const WORKFLOW_LAUNCHES_TABLE = "happy_agent_module_workflow_launches";

/** The tables the removed workflows feature kept. Saved runs stay in them; nothing reads them. */
export const workflowMigrations: readonly AgentModuleMigration[] = [
    [
        "001-workflows-runs",
        async (ctx) => {
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE TABLE IF NOT EXISTS ${sql.raw(WORKFLOW_RUNS_TABLE)} (
                    agent_id TEXT NOT NULL,
                    id TEXT NOT NULL,
                    workflow TEXT NOT NULL,
                    status TEXT NOT NULL,
                    created_at BIGINT NOT NULL,
                    updated_at BIGINT NOT NULL,
                    run_json TEXT NOT NULL,
                    PRIMARY KEY (agent_id, id)
                )`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE INDEX IF NOT EXISTS ${sql.raw(`${WORKFLOW_RUNS_TABLE}_agent_status_id`)}
                    ON ${sql.raw(WORKFLOW_RUNS_TABLE)} (agent_id, status, id)`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE TABLE IF NOT EXISTS ${sql.raw(WORKFLOW_LOGS_TABLE)} (
                    agent_id TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    position BIGINT NOT NULL,
                    text TEXT NOT NULL,
                    PRIMARY KEY (agent_id, run_id, position)
                )`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE TABLE IF NOT EXISTS ${sql.raw(WORKFLOW_RECEIPTS_TABLE)} (
                    agent_id TEXT NOT NULL,
                    operation_id TEXT NOT NULL,
                    value_json TEXT NOT NULL,
                    PRIMARY KEY (agent_id, operation_id)
                )`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE TABLE IF NOT EXISTS ${sql.raw(WORKFLOW_PROOFS_TABLE)} (
                    agent_id TEXT NOT NULL,
                    operation_id TEXT NOT NULL,
                    value_json TEXT NOT NULL,
                    PRIMARY KEY (agent_id, operation_id)
                )`,
            );
        },
    ],
    [
        "002-workflows-drop-replay-evidence",
        async (ctx) => {
            await agentDatabaseRun(
                ctx.db,
                sql`DROP TABLE IF EXISTS ${sql.raw(WORKFLOW_RECEIPTS_TABLE)}`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`DROP TABLE IF EXISTS ${sql.raw(WORKFLOW_PROOFS_TABLE)}`,
            );
        },
    ],
    [
        "003-workflows-execution",
        async (ctx) => {
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE TABLE IF NOT EXISTS ${sql.raw(WORKFLOW_CHECKPOINTS_TABLE)} (
                    agent_id TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    snapshot BLOB NOT NULL,
                    next_call_index BIGINT NOT NULL,
                    phase TEXT NOT NULL,
                    PRIMARY KEY (agent_id, run_id)
                )`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE TABLE IF NOT EXISTS ${sql.raw(WORKFLOW_AGENT_CALLS_TABLE)} (
                    agent_id TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    call_index BIGINT NOT NULL,
                    collaborator_id TEXT NOT NULL,
                    signature TEXT NOT NULL,
                    output_json TEXT,
                    error TEXT,
                    PRIMARY KEY (agent_id, run_id, call_index)
                )`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE UNIQUE INDEX IF NOT EXISTS ${sql.raw(`${WORKFLOW_AGENT_CALLS_TABLE}_collaborator`)}
                    ON ${sql.raw(WORKFLOW_AGENT_CALLS_TABLE)} (collaborator_id)`,
            );
            await agentDatabaseRun(
                ctx.db,
                sql`CREATE TABLE IF NOT EXISTS ${sql.raw(WORKFLOW_LAUNCHES_TABLE)} (
                    agent_id TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    launch_json TEXT NOT NULL,
                    PRIMARY KEY (agent_id, run_id)
                )`,
            );
        },
    ],
];
