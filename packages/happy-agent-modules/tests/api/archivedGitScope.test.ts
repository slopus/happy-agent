import { describe, expect, it } from "vitest";

import { archivedGitScope } from "../../sources/api/impl/archivedGitScope.js";

describe("archivedGitScope", () => {
    it("names what an archive takes out of live Git the moment it is chosen", () => {
        const project = { id: "project-1" };
        const workspace = { id: "workspace-1" };
        const bot = { id: "bot-1", status: "archived" };
        const task = { id: "task-1", status: "archived" };
        const scope = (event: Record<string, unknown>) => archivedGitScope(event as never);

        expect(scope({ type: "project_archived", project })).toEqual({ projectId: "project-1" });
        expect(scope({ type: "project_deleted", project })).toEqual({ projectId: "project-1" });
        expect(scope({ type: "workspace_updated", change: "begin_archive", workspace })).toEqual({
            workspaceId: "workspace-1",
        });
        expect(scope({ type: "workspace_archived", workspace })).toEqual({
            workspaceId: "workspace-1",
        });
        expect(scope({ type: "workspace_deleted", workspace })).toEqual({
            workspaceId: "workspace-1",
        });
        expect(scope({ type: "bot_updated", bot })).toEqual({ projectId: "bot-1" });
        expect(scope({ type: "bot_deleted", bot })).toEqual({ projectId: "bot-1" });
        expect(scope({ type: "task_updated", task })).toEqual({ projectId: "task-1" });
        expect(scope({ type: "task_deleted", task })).toEqual({ projectId: "task-1" });
    });

    it("leaves everything still in service alone", () => {
        const scope = (event: Record<string, unknown>) => archivedGitScope(event as never);

        expect(scope({ type: "project_restored", project: { id: "project-1" } })).toBeUndefined();
        expect(
            scope({ type: "workspace_updated", change: "set_branch", workspace: { id: "w" } }),
        ).toBeUndefined();
        expect(
            scope({ type: "bot_updated", bot: { id: "bot-1", status: "active" } }),
        ).toBeUndefined();
        expect(
            scope({ type: "task_updated", task: { id: "task-1", status: "active" } }),
        ).toBeUndefined();
    });
});
