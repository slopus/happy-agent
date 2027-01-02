import type { AgentModule, AgentModuleHooks, AgentSystemRef } from "@slopus/happy-agent-base";
import type { Sidebar, SidebarFolderResponse } from "@slopus/happy-agent-client";
import { createId } from "@paralleldrive/cuid2";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { afterCommit, type Context } from "@steve.kite/stdlib";

import { ArtifactsModule } from "../artifacts/index.js";
import { BotsModule } from "../bots/index.js";
import { requireDurableCommit } from "../impl/durableCommit.js";
import { isUserOriginMetadata } from "../impl/messageOrigin.js";
import { SurfacesModule } from "../surfaces/index.js";
import { TasksModule } from "../tasks/index.js";
import { TeamAuthenticationError, TeamModule, teamUser } from "../team/index.js";
import { applySidebarChange, openEntry } from "./impl/applySidebarChange.js";
import { fillSidebar } from "./impl/fillSidebar.js";
import { presentFolder, presentSidebar } from "./impl/presentSidebar.js";
import { raiseInSidebar } from "./impl/raiseInSidebar.js";
import { SidebarDraft } from "./impl/SidebarDraft.js";
import { HOME_ITEMS, parseSidebarItem } from "./impl/sidebarItems.js";
import { sidebarKeysBetween } from "./impl/sidebarOrderKeys.js";
import { querySidebar } from "./persistence/querySidebar.js";
import { querySidebarOwners } from "./persistence/querySidebarOwners.js";
import { saveSidebar } from "./persistence/saveSidebar.js";
import {
    deleteSidebarVault,
    querySidebarVaultMembers,
    saveSidebarVault,
} from "./persistence/sidebarVaults.js";
import { touchSidebar } from "./persistence/touchSidebar.js";
import {
    sidebarOwnerSchema,
    STANDALONE_SIDEBAR_OWNER,
    type SidebarChange,
    type SidebarListener,
    type SidebarOwner,
    type SidebarUpdatedEvent,
    type StoredSidebar,
} from "./Sidebar.js";
import { SidebarError } from "./SidebarError.js";
import { sidebarMigrations } from "./SidebarMigrations.js";

const HOME = "Home";
const archivedAgentSchema = Type.Object({ archivedAt: Type.Number() });
const archivalChangeSchema = Type.Object({ archivedAt: Type.Unknown() });

/** A layout as its person is shown it, and the ID of what the change made, if anything. */
export interface SidebarChanged {
    readonly sidebar: Sidebar;
    readonly madeId?: string;
}

/**
 * Each person's own sidebar: spaces, the groups of items they pinned in them, and the recents.
 *
 * It only arranges. Bots, tasks, projects, workspaces, and Surfaces keep their own order, which
 * this module reads to lay out a first sidebar and never writes, and nothing it keeps reaches an
 * agent. In team mode the owner is the authenticated member; standalone, the installation's one
 * person. An item the person stops seeing keeps its place and is left out of what they are shown.
 */
export class SidebarModule implements AgentModule {
    readonly name = "sidebar";
    readonly migrations = sidebarMigrations;

    readonly #team: TeamModule;
    readonly #bots: BotsModule;
    readonly #tasks: TasksModule;
    readonly #surfaces: SurfacesModule;
    readonly #artifacts: ArtifactsModule;
    readonly #listeners = new Set<SidebarListener>();
    #agents: AgentSystemRef | undefined;

    constructor(
        team: TeamModule,
        bots: BotsModule,
        tasks: TasksModule,
        surfaces: SurfacesModule,
        artifacts: ArtifactsModule,
    ) {
        this.#team = team;
        this.#bots = bots;
        this.#tasks = tasks;
        this.#surfaces = surfaces;
        this.#artifacts = artifacts;

        bots.onEventTransactional(async (ctx, event) => {
            const item = `bot:${event.bot.id}`;
            if (event.type === "bot_deleted") {
                await this.#forget(ctx, item);
            } else if (event.type === "bot_created") {
                const maker = event.creatorAgentId === undefined ? this.#caller(ctx) : undefined;
                if (maker !== undefined) await this.#raise(ctx, maker, item);
                await this.#touch(
                    ctx,
                    (await querySidebarOwners(ctx)).filter((owner) => owner !== maker),
                );
            } else if (event.bot.status !== event.previousBot.status) {
                await this.#touch(ctx, await querySidebarOwners(ctx));
            }
        });
        tasks.onEventTransactional(async (ctx, event) => {
            if (event.type === "task_joined") {
                const owner = ownerOf(event.membership.memberId);
                if (owner !== undefined)
                    await this.#raise(ctx, owner, `task:${event.membership.taskId}`);
            } else if (event.type === "task_left") {
                const owner = ownerOf(event.membership.memberId);
                if (owner !== undefined) await this.#touch(ctx, [owner]);
            } else if (event.type === "task_deleted") {
                await this.#forget(ctx, `task:${event.task.id}`);
            } else if (
                event.type === "task_updated" &&
                event.task.status !== event.previousTask.status
            ) {
                await this.#touch(ctx, await querySidebarOwners(ctx));
            }
        });
        surfaces.onEventTransactional(async (ctx, event) => {
            if (event.type === "surface.created") {
                if (event.payload.surface.type === "vault")
                    await this.#syncVault(ctx, event.payload.surface);
            } else if (event.type === "surface.updated") {
                const surface = await surfaces.get(ctx, event.payload.surfaceId);
                if (surface?.type === "vault") await this.#syncVault(ctx, surface);
            }
        });
        artifacts.onEventTransactional(async (ctx, event) => {
            if (event.type !== "artifact_deleted") return;
            await this.#touch(ctx, await querySidebarOwners(ctx, `artifact:${event.artifact.id}`));
        });
    }

    readonly beforeStart = (_ctx: Context, agents: AgentSystemRef): AgentModuleHooks => {
        this.#agents = agents;
        return {
            messageAccepted: async (ctx, scope, accepted) => {
                if (accepted.message.role !== "user" || !isUserOriginMetadata(accepted.metadata))
                    return;
                const owner = this.#team.enabled
                    ? ownerOf(accepted.metadata?.["userId"])
                    : STANDALONE_SIDEBAR_OWNER;
                if (owner === undefined) return;
                await ctx.inTx(async (tx) => {
                    const item = await this.#rootItem(tx, scope.agent.id);
                    if (item === undefined || item.startsWith("vault:")) return;
                    if ((await this.#visible(tx, owner, [item])).has(item))
                        await this.#raise(tx, owner, item);
                });
            },
            metadataChangedTransact: async (ctx, scope, change) => {
                if (!Value.Check(archivalChangeSchema, change.update)) return;
                await this.#touch(ctx, await querySidebarOwners(ctx, `agent:${scope.agent.id}`));
            },
            agentErasedTransact: async (ctx, _scope, agent) => {
                await this.#forget(ctx, `agent:${agent.id}`);
            },
        };
    };

    /** Watch changes of anyone's layout, after their transaction commits. */
    onEvent(listener: SidebarListener): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    /** The caller's layout, laid out on the first read, with new bots, tasks, and vaults placed. */
    async read(ctx: Context): Promise<Sidebar> {
        return (await this.#edit(ctx, [], () => undefined)).sidebar;
    }

    /** Apply one change to the caller's layout; a refusal throws a `SidebarError`. */
    async change(ctx: Context, change: SidebarChange): Promise<SidebarChanged> {
        return await this.#edit(ctx, namedItems(change), (draft) =>
            applySidebarChange(draft, change),
        );
    }

    /**
     * The caller opened `item` somewhere: put it on top of the recents of every space in which it
     * has no place. Never refused for what it names. A bot's, task's, or vault's own conversation
     * is that; any other is placed only where nothing it belongs to is shown.
     */
    async visit(ctx: Context, item: string): Promise<Sidebar> {
        return await ctx.inTx(async (tx) => {
            const parsed = parseSidebarItem(item);
            if (parsed === undefined || parsed.kind === "split") return await this.read(tx);
            let visited: string | undefined = item;
            let above: readonly string[] = [];
            if (parsed.kind === "agent") {
                const lineage = await this.#lineage(tx, parsed.id);
                // A project's conversation has the projects' own section.
                if (lineage.root === undefined) return await this.read(tx);
                if (lineage.above.length === 0) visited = lineage.root;
                else above = [...lineage.above.slice(0, -1), lineage.root];
            }
            const { sidebar } = await this.#edit(tx, [visited, ...above], (draft) => {
                if (!draft.sees(visited)) return undefined;
                for (const { id } of draft.spaces()) {
                    if (!above.some((ancestor) => draft.shows(id, ancestor)))
                        openEntry(draft, id, visited);
                }
                return undefined;
            });
            return sidebar;
        });
    }

    /** One of the caller's folders, and where it stands. */
    async folder(ctx: Context, folderId: string): Promise<SidebarFolderResponse> {
        const owner = this.#requireCaller(ctx);
        return await ctx.inTx(async (tx) => {
            const { draft } = await this.#prepare(tx, owner, []);
            const folder = draft.folder(folderId);
            if (folder === undefined) {
                throw new SidebarError("not_found", "The sidebar folder was not found.");
            }
            const placed = draft.spaces().flatMap(({ id: spaceId }) => {
                const entry = draft.entry(spaceId, `folder:${folderId}`);
                return entry === undefined || entry.hidden
                    ? []
                    : [{ spaceId, widgetId: entry.widgetId }];
            });
            return { folder: presentFolder(draft, folder, owner), placed, canShare: false };
        });
    }

    /** Read, work the change into a draft, save what differs, and announce it, in one transaction. */
    async #edit(
        ctx: Context,
        names: readonly string[],
        work: (draft: SidebarDraft) => string | undefined,
    ): Promise<SidebarChanged> {
        const owner = this.#requireCaller(ctx);
        return await ctx.inTx(async (tx) => {
            const { stored, draft, implicit } = await this.#prepare(tx, owner, names);
            const madeId = work(draft);
            // A new space starts with the implicit items, and a folder gone gives its back.
            fillSidebar(draft, implicit);
            const saved = await saveSidebar(tx, owner, stored, draft.state);
            if (saved !== undefined) {
                this.#announce(tx, { owner, revision: saved.revision, background: false });
                await requireDurableCommit(tx);
            }
            const shown = saved === undefined ? draft : draft.saved(saved);
            return {
                sidebar: presentSidebar(shown, owner),
                ...(madeId === undefined ? {} : { madeId }),
            };
        });
    }

    /** The owner's layout as a draft, made when they have none, with implicit items placed. */
    async #prepare(
        ctx: Context,
        owner: SidebarOwner,
        names: readonly string[],
    ): Promise<{
        stored: StoredSidebar | undefined;
        draft: SidebarDraft;
        implicit: readonly string[];
    }> {
        const stored = await querySidebar(ctx, owner);
        const implicit = await this.#implicit(ctx, owner);
        const state = stored ?? firstSidebar();
        if (stored === undefined) {
            for (const item of implicit) {
                if (item.startsWith("vault:")) await saveSidebarVault(ctx, owner, item.slice(6));
            }
        }
        const sees = await this.#visible(ctx, owner, [
            ...names,
            ...state.entries.map(({ item }) => item),
            ...state.splits.flatMap(({ leading, trailing }) => [leading, trailing]),
            ...state.folderItems.map(({ item }) => item),
        ]);
        for (const item of implicit) sees.add(item);
        const draft = new SidebarDraft(state, sees);
        fillSidebar(draft, implicit);
        return { stored, draft, implicit };
    }

    /** What belongs in the recents without being asked for, in the orders each kind keeps. */
    async #implicit(ctx: Context, owner: SidebarOwner): Promise<string[]> {
        const bots = (await this.#bots.list(ctx)).filter((bot) => bot.status === "active");
        const vaults = (await this.#surfaces.list(ctx)).flatMap((surface) => {
            if (surface.type !== "vault") return [];
            const member = surface.members.find(
                ({ userId }) => this.#memberOwner(userId) === owner,
            );
            return member === undefined ? [] : [{ id: surface.id, orderKey: member.orderKey }];
        });
        vaults.sort((left, right) => (left.orderKey < right.orderKey ? -1 : 1));
        return [
            ...bots.map(({ id }) => `bot:${id}`),
            ...(await this.#activeTasks(ctx, owner)).map((id) => `task:${id}`),
            ...vaults.map(({ id }) => `vault:${id}`),
        ];
    }

    async #activeTasks(ctx: Context, owner: SidebarOwner): Promise<string[]> {
        const member = this.#tasks.memberFor(
            owner === STANDALONE_SIDEBAR_OWNER ? undefined : owner,
        );
        if (member === undefined) return [];
        return (await this.#tasks.listForMember(ctx, member))
            .filter(({ task }) => task.status === "active")
            .map(({ task }) => task.id);
    }

    /** Which of these plain items the person sees now; splits and folders follow from theirs. */
    async #visible(
        ctx: Context,
        owner: SidebarOwner,
        items: readonly string[],
    ): Promise<Set<string>> {
        const seen = new Set<string>();
        let tasks: ReadonlySet<string> | undefined;
        for (const item of new Set(items)) {
            const parsed = parseSidebarItem(item);
            if (parsed === undefined) continue;
            const { kind, id } = parsed;
            let sees = false;
            if (kind === "nav") sees = true;
            else if (kind === "bot") sees = (await this.#bots.get(ctx, id))?.status === "active";
            else if (kind === "task") {
                tasks ??= new Set(await this.#activeTasks(ctx, owner));
                sees = tasks.has(id);
            } else if (kind === "artifact")
                sees = (await this.#artifacts.get(ctx, id))?.status === "active";
            else if (kind === "vault") sees = (await this.#surfaces.get(ctx, id))?.type === "vault";
            else if (kind === "agent") sees = await this.#seesAgent(ctx, id);
            if (sees) seen.add(item);
        }
        return seen;
    }

    /** A conversation under another, while neither it nor the bot or task at the top is archived. */
    async #seesAgent(ctx: Context, agentId: string): Promise<boolean> {
        const config = await this.#agents?.config(ctx, agentId);
        if (config === undefined || Value.Check(archivedAgentSchema, config.metadata)) return false;
        const { root, above } = await this.#lineage(ctx, agentId);
        if (above.length === 0) return false;
        const owner = root === undefined ? undefined : parseSidebarItem(root);
        if (owner?.kind === "bot")
            return (await this.#bots.get(ctx, owner.id))?.status === "active";
        if (owner?.kind === "task")
            return (await this.#tasks.get(ctx, owner.id))?.status === "active";
        return true;
    }

    /** The conversations above one, nearest first, and the item the topmost is, if it is any. */
    async #lineage(
        ctx: Context,
        agentId: string,
    ): Promise<{ readonly root: string | undefined; readonly above: readonly string[] }> {
        const above: string[] = [];
        let top = agentId;
        for (;;) {
            const parent = (await this.#agents?.parentOf(ctx, top)) ?? null;
            if (parent === null || above.includes(`agent:${parent}`)) break;
            above.push(`agent:${parent}`);
            top = parent;
        }
        return { root: await this.#rootItem(ctx, top), above };
    }

    /** The bot, task, or vault whose own conversation this is. */
    async #rootItem(ctx: Context, agentId: string): Promise<string | undefined> {
        const bot = await this.#bots.forAgent(ctx, agentId);
        if (bot !== undefined) return `bot:${bot.id}`;
        const task = await this.#tasks.forAgent(ctx, agentId);
        if (task !== undefined) return `task:${task.id}`;
        const chat = await this.#surfaces.chatForAgent(ctx, agentId);
        if (chat === undefined) return undefined;
        const surface = await this.#surfaces.get(ctx, chat.surfaceId);
        return surface?.type === "vault" ? `vault:${surface.id}` : undefined;
    }

    /** Something happened in an item the person sees: on top of the recents, unless pinned. */
    async #raise(ctx: Context, owner: SidebarOwner, item: string): Promise<void> {
        await this.#rewrite(ctx, owner, item, (draft) => raiseInSidebar(draft, item));
    }

    /** The item is gone for good: take it out of every layout. */
    async #forget(ctx: Context, item: string): Promise<void> {
        const named = await querySidebarOwners(ctx, item);
        for (const owner of named) {
            await this.#rewrite(ctx, owner, item, (draft) => {
                leave(draft, item);
                draft.leaveFolders(item);
            });
        }
    }

    /** Raise the vault for whoever just became a member, and take it out for whoever left. */
    async #syncVault(
        ctx: Context,
        vault: { readonly id: string; readonly members: readonly { userId: string | null }[] },
    ): Promise<void> {
        const item = `vault:${vault.id}`;
        const members = vault.members.flatMap(({ userId }) => this.#memberOwner(userId) ?? []);
        const known = await querySidebarVaultMembers(ctx, vault.id);
        const readers = await querySidebarOwners(ctx);
        for (const owner of members) {
            if (known.includes(owner) || !readers.includes(owner)) continue;
            await saveSidebarVault(ctx, owner, vault.id);
            await this.#raise(ctx, owner, item);
        }
        for (const owner of known) {
            if (members.includes(owner)) continue;
            await deleteSidebarVault(ctx, owner, vault.id);
            await this.#rewrite(ctx, owner, item, (draft) => leave(draft, item));
        }
    }

    /** Change a layout on its person's behalf; someone who never read theirs is passed by. */
    async #rewrite(
        ctx: Context,
        owner: SidebarOwner,
        item: string,
        work: (draft: SidebarDraft) => void,
    ): Promise<void> {
        await ctx.inTx(async (tx) => {
            const stored = await querySidebar(tx, owner);
            if (stored === undefined) return;
            const draft = new SidebarDraft(stored, new Set([item]));
            work(draft);
            const saved = await saveSidebar(tx, owner, stored, draft.state);
            if (saved !== undefined)
                this.#announce(tx, { owner, revision: saved.revision, background: true });
        });
    }

    /** What these people are shown changed though nothing stored did: have them read again. */
    async #touch(ctx: Context, owners: readonly SidebarOwner[]): Promise<void> {
        for (const owner of owners) {
            const revision = await touchSidebar(ctx, owner);
            if (revision !== undefined) this.#announce(ctx, { owner, revision, background: true });
        }
    }

    #announce(ctx: Context, event: SidebarUpdatedEvent): void {
        afterCommit(ctx, async (eventCtx) => {
            for (const listener of Array.from(this.#listeners)) {
                try {
                    await listener(eventCtx, event);
                } catch (error: unknown) {
                    eventCtx.log.error("A sidebar subscriber failed.", {}, error);
                }
            }
        });
    }

    /** Who is asking, or undefined when the work is nobody's request. */
    #caller(ctx: Context): SidebarOwner | undefined {
        return this.#team.enabled ? teamUser(ctx)?.id : STANDALONE_SIDEBAR_OWNER;
    }

    #requireCaller(ctx: Context): SidebarOwner {
        const owner = this.#caller(ctx);
        if (owner === undefined) throw new TeamAuthenticationError();
        return owner;
    }

    /** A Surface member's owner: standalone, its one person has no user ID. */
    #memberOwner(userId: string | null): SidebarOwner | undefined {
        if (this.#team.enabled) return userId ?? undefined;
        return userId === null ? STANDALONE_SIDEBAR_OWNER : undefined;
    }
}

/** Home, with its pages pinned in a list. */
function firstSidebar(): StoredSidebar {
    const spaceId = createId();
    const widgetId = createId();
    const [orderKey] = sidebarKeysBetween(null, null, 1) as [string];
    const keys = sidebarKeysBetween(null, null, HOME_ITEMS.length);
    return {
        // No change is at this revision: saving the layout gives it its first.
        revision: 0,
        spaces: [{ id: spaceId, name: HOME, orderKey, mutationId: null }],
        widgets: [{ id: widgetId, spaceId, kind: "list", orderKey, mutationId: null }],
        entries: HOME_ITEMS.map((item, index) => ({
            spaceId,
            item,
            widgetId,
            orderKey: keys[index]!,
            hidden: false,
        })),
        splits: [],
        folders: [],
        folderItems: [],
    };
}

function leave(draft: SidebarDraft, item: string): void {
    for (const { id } of draft.spaces()) draft.takeOut(id, item);
}

function ownerOf(userId: unknown): SidebarOwner | undefined {
    return Value.Check(sidebarOwnerSchema, userId) ? userId : undefined;
}

/** The items a change names beyond those the layout holds. */
function namedItems(change: SidebarChange): string[] {
    if (change.type === "createSplit") return [change.item, change.onto];
    if (change.type === "createFolder") return [...change.items];
    return "item" in change ? [change.item] : [];
}
