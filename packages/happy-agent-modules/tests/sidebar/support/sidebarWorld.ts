import type {
    AgentMetadata,
    AgentModuleHooks,
    AgentModuleScope,
    AgentSystemRef,
} from "@slopus/happy-agent-base";
import type { Sidebar } from "@slopus/happy-agent-client";
import type { Context } from "@steve.kite/stdlib";

import type { ArtifactsModule } from "../../../sources/artifacts/index.js";
import type { BotsModule } from "../../../sources/bots/index.js";
import {
    SidebarModule,
    type SidebarChange,
    type SidebarUpdatedEvent,
} from "../../../sources/sidebar/index.js";
import type { SurfacesModule } from "../../../sources/surfaces/index.js";
import type { TasksModule } from "../../../sources/tasks/index.js";
import { withTeamUser, type TeamModule, type TeamUser } from "../../../sources/team/index.js";
import { moduleDatabase } from "../../support/moduleDatabase.js";

type Listener = (ctx: Context, event: never) => Promise<void>;
type Bot = { id: string; agentId: string; status: "active" | "archived" };
type Task = Bot & { members: string[] };
type Vault = { id: string; type: string; members: { userId: string | null; orderKey: string }[] };

/**
 * The sidebar over a real database and plain catalogs standing in for the modules it reads. Each
 * catalog announces its changes inside a transaction, as the real modules do.
 */
export async function sidebarWorld(options: { readonly team?: boolean } = {}) {
    const bots: Bot[] = [];
    const tasks: Task[] = [];
    const vaults: Vault[] = [];
    const artifacts = new Map<string, "active" | "deleted">();
    const agents = new Map<string, { parent: string | null; metadata: AgentMetadata }>();
    const listeners = {
        bots: new Set<Listener>(),
        tasks: new Set<Listener>(),
        surfaces: new Set<Listener>(),
        artifacts: new Set<Listener>(),
    };
    const team = { enabled: options.team ?? false } as unknown as TeamModule;
    const catalog = (name: keyof typeof listeners) => ({
        onEventTransactional: (listener: Listener) => listeners[name].add(listener),
    });
    const start = (): { sidebar: SidebarModule; hooks: AgentModuleHooks } => {
        for (const set of Object.values(listeners)) set.clear();
        const sidebar = new SidebarModule(
            team,
            {
                ...catalog("bots"),
                list: async () => structuredClone(bots),
                get: async (_ctx: Context, id: string) => bots.find((bot) => bot.id === id),
                forAgent: async (_ctx: Context, id: string) =>
                    bots.find(({ agentId }) => agentId === id),
            } as unknown as BotsModule,
            {
                ...catalog("tasks"),
                memberFor: (userId: string | undefined) => (team.enabled ? userId : "standalone"),
                get: async (_ctx: Context, id: string) => tasks.find((task) => task.id === id),
                forAgent: async (_ctx: Context, id: string) =>
                    tasks.find(({ agentId }) => agentId === id),
                listForMember: async (_ctx: Context, member: string) =>
                    tasks
                        .filter(({ members }) => members.includes(member))
                        .map((task) => ({ task, membership: {} })),
            } as unknown as TasksModule,
            {
                ...catalog("surfaces"),
                list: async () => structuredClone(vaults),
                get: async (_ctx: Context, id: string) => vaults.find((vault) => vault.id === id),
                chatForAgent: async () => undefined,
            } as unknown as SurfacesModule,
            {
                ...catalog("artifacts"),
                get: async (_ctx: Context, id: string) => {
                    const status = artifacts.get(id);
                    return status === undefined ? undefined : { id, status };
                },
            } as unknown as ArtifactsModule,
        );
        sidebar.onEvent((_ctx, event) => {
            events.push(event);
        });
        const hooks = sidebar.beforeStart(
            undefined as never,
            {
                config: async (_ctx: Context, id: string) => agents.get(id),
                parentOf: async (_ctx: Context, id: string) => agents.get(id)?.parent ?? null,
            } as unknown as AgentSystemRef,
        );
        return { sidebar, hooks };
    };
    const events: SidebarUpdatedEvent[] = [];
    let running = start();
    const database = moduleDatabase(running.sidebar.migrations, "sidebar");
    await database.ready;
    const ctx = database.context;
    const announce = async (from: keyof typeof listeners, event: object, as: Context = ctx) =>
        await as.inTx(async (tx) => {
            for (const listener of listeners[from]) await listener(tx, event as never);
        });

    return {
        ctx,
        events,
        bots,
        tasks,
        vaults,
        artifacts,
        agents,
        announce,
        close: database.close,
        get sidebar() {
            return running.sidebar;
        },
        /** A new process over the same database. */
        restart: () => {
            running = start();
        },
        addBot: async (id: string, creatorAgentId?: string) => {
            const bot: Bot = { id, agentId: `${id}agent`, status: "active" };
            bots.push(bot);
            agents.set(bot.agentId, { parent: null, metadata: {} });
            await announce("bots", { type: "bot_created", bot, creatorAgentId });
        },
        addTask: async (id: string, ...members: string[]) => {
            const task: Task = { id, agentId: `${id}agent`, status: "active", members };
            tasks.unshift(task);
            agents.set(task.agentId, { parent: null, metadata: {} });
            for (const memberId of members) {
                await announce("tasks", {
                    type: "task_joined",
                    membership: { taskId: id, memberId },
                });
            }
        },
        setTaskStatus: async (id: string, status: Task["status"]) => {
            const task = tasks.find((candidate) => candidate.id === id)!;
            const previousTask = { ...task };
            task.status = status;
            await announce("tasks", { type: "task_updated", task, previousTask });
        },
        setVaultMembers: async (id: string, ...members: (string | null)[]) => {
            let vault = vaults.find((candidate) => candidate.id === id);
            const created = vault === undefined;
            if (vault === undefined) vaults.push((vault = { id, type: "vault", members: [] }));
            vault.members = members.map((userId) => ({ userId, orderKey: id }));
            await announce(
                "surfaces",
                created
                    ? { type: "surface.created", payload: { surface: vault } }
                    : { type: "surface.updated", payload: { surfaceId: id } },
            );
        },
        /** A message the person sent, once the agent took it. */
        sendMessage: async (agentId: string, metadata: AgentMetadata = { messageOrigin: "user" }) =>
            await running.hooks.messageAccepted!(
                ctx,
                { agent: { id: agentId } } as AgentModuleScope,
                { message: { role: "user" }, metadata } as never,
            ),
        archiveAgent: async (agentId: string) => {
            const agent = agents.get(agentId)!;
            agent.metadata = { archivedAt: 1 };
            await ctx.inTx(
                async (tx) =>
                    await running.hooks.metadataChangedTransact!(
                        tx,
                        { agent: { id: agentId } } as AgentModuleScope,
                        { update: { archivedAt: 1 } } as never,
                    ),
            );
        },
        change: async (change: SidebarChange, as: Context = ctx) =>
            await running.sidebar.change(as, change),
    };
}

export type SidebarWorld = Awaited<ReturnType<typeof sidebarWorld>>;

export function member(ctx: Context, id: string): Context {
    return withTeamUser(ctx, { id } as TeamUser);
}

/** One space's items: its widgets in order, then its recents, then what is hidden there. */
export function laidOut(sidebar: Sidebar, index = 0) {
    const space = sidebar.spaces[index]!;
    const at = (widgetId: string | null) =>
        sidebar.entries
            .filter((entry) => entry.spaceId === space.id && entry.widgetId === widgetId)
            .map(({ item }) => item);
    return {
        widgets: space.widgets.map(({ id }) => at(id)),
        recents: at(null),
        hidden: sidebar.hidden
            .filter(({ spaceId }) => spaceId === space.id)
            .map(({ item }) => item),
    };
}
