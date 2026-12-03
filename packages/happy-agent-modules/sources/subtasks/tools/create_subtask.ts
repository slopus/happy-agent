import { createId } from "@paralleldrive/cuid2";
import { defineAgentTool, type AgentPermissionMode } from "@slopus/happy-agent-base";
import { formatNamedHappyLink } from "../../utils/formatNamedHappyLink.js";

import { createSubtaskToolInputSchema, subtaskResultSchema } from "../Subtask.js";
import type { CollaborationCreator } from "../../collaboration/index.js";
import type { SubtasksModule } from "../SubtasksModule.js";
import { getOrCreateDurably } from "../../impl/durableCommit.js";

/**
 * `creatorPermissionMode` is the coordinator's persistent mode, which the subtask runs in unless
 * the call sets read_only or full_mode.
 */
export function createSubtaskTool(
    subtasks: SubtasksModule,
    agentId: string,
    creator: CollaborationCreator,
    creatorPermissionMode: AgentPermissionMode,
    options: string,
) {
    return defineAgentTool({
        name: "create_subtask",
        defer: true,
        capabilities: [
            "Create user-interactive subtasks for a bot or task, sharing its folder or using a new project workspace.",
        ],
        searchKeywords: ["subtask", "delegate work", "project subtask", "workspace subtask"],
        description: [
            "Create a user-visible subtask you coordinate. Only bots, tasks, and subtasks may create one; depth is limited to two levels below a bot or task, not two siblings.",
            "Reserve subtasks for substantial, distinct workstreams, such as changes across projects; handle small steps inline. Usually create second-level subtasks only on explicit user request. Honor explicit subtask requests.",
            "Sidebar title: prefer 2–3 words; 4 at most, as a last resort. Put details in text.",
            "Omit workspace to share your filesystem, or supply workspace with projectId and a short name for a new workspace. Work starts after setup.",
            "The subtask runs in your current permission mode. Set read_only to run it in Read only. Set full_mode to run it in Full access, which is allowed only while you are in Full access yourself.",
            "When serviceTier is omitted, the subtask inherits your tier if the chosen model and provider support it; otherwise it uses regular service.",
            "Returns the agent ID without waiting. When the subtask stops working, only its final message is reported to you, and that report wakes you, even when you are idle; its intermediate messages are not reported. Coordinate via send_agent_message and archive direct subtasks with archive_subtask. Users can message or archive them.",
            "Keep delegated work in the subtask. Ask its agent through send_agent_message for progress, findings, diffs, verification, or follow-up changes. Do not directly inspect or modify its files or run commands in its workspace. Direct access to another workspace often requires elevated permissions and review by the reviewer model; talking to its agent avoids unnecessary permission reviews.",
            `Choose a model and effort; harness and provider default to yours when they serve the model.\n\n${options}\n\nCall agent_options for the current list.`,
        ].join("\n\n"),
        parameters: createSubtaskToolInputSchema,
        returnType: subtaskResultSchema,
        durable: true,
        shouldReviewInAutoMode: () => false,
        autoReview: "never",
        execute: async (ctx, input, call) => ({
            ...(await subtasks.create(
                ctx,
                agentId,
                input,
                await getOrCreateDurably(ctx, call.kv, "agentId", () => createId()),
                input.workspace === undefined
                    ? undefined
                    : await getOrCreateDurably(ctx, call.kv, "workspaceId", () => createId()),
                creator,
                { creatorPermissionMode },
            )),
            title: input.title,
        }),
        toLLM: (result) => [
            {
                type: "text",
                text: `Created subtask ${result.agentId}${result.workspaceId === undefined ? " sharing your filesystem" : ` in workspace ${result.workspaceId}`}. It runs independently; use send_agent_message to coordinate with it. Mention it in chat as ${formatNamedHappyLink({ type: "reference", reference: { kind: "agent", id: result.agentId } }, result.title, "this subtask")}.`,
            },
        ],
    });
}
