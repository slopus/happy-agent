import type { BotEvent } from "../../bots/index.js";
import type { ProjectEvent } from "../../projects/index.js";
import type { TaskEvent } from "../../tasks/index.js";
import type { WorkspaceEvent } from "../../workspaces/index.js";

/**
 * What a catalog event takes out of service, as the live Git watch names it, or nothing.
 *
 * A watched project, task, or bot folder names it as its `projectId`, and a workspace cut from a
 * project names it as its `workspaceId`. A workspace leaves service when its archive begins,
 * which is when the person chose it, not when its folder is finally gone.
 */
export function archivedGitScope(
    event: BotEvent | ProjectEvent | TaskEvent | WorkspaceEvent,
): { readonly projectId: string } | { readonly workspaceId: string } | undefined {
    switch (event.type) {
        case "project_archived":
        case "project_deleted":
            return { projectId: event.project.id };
        case "workspace_archived":
        case "workspace_deleted":
            return { workspaceId: event.workspace.id };
        case "workspace_updated":
            return event.change === "begin_archive"
                ? { workspaceId: event.workspace.id }
                : undefined;
        case "bot_deleted":
            return { projectId: event.bot.id };
        case "bot_updated":
            return event.bot.status === "archived" ? { projectId: event.bot.id } : undefined;
        case "task_deleted":
            return { projectId: event.task.id };
        case "task_updated":
            return event.task.status === "archived" ? { projectId: event.task.id } : undefined;
        default:
            return undefined;
    }
}
