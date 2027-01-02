import type { Sidebar, SidebarFolder } from "@slopus/happy-agent-client";

import type { SidebarOwner, StoredSidebarFolder } from "../Sidebar.js";
import { compare, type SidebarDraft } from "./SidebarDraft.js";

/**
 * The layout as its person is shown it: without the items they do not see now, and with a split of
 * which they see one half as that half.
 */
export function presentSidebar(draft: SidebarDraft, owner: SidebarOwner): Sidebar {
    const sidebar: Sidebar = {
        spaces: [],
        entries: [],
        hidden: [],
        splits: [],
        folders: [],
        links: [],
        revision: draft.state.revision,
    };
    const standing = new Set<string>();
    for (const space of draft.spaces()) {
        const widgets = draft.widgets(space.id);
        sidebar.spaces.push({
            id: space.id,
            name: space.name,
            orderKey: space.orderKey,
            widgets: widgets.map(({ id, kind, orderKey }) => ({ id, kind, orderKey })),
        });
        for (const widgetId of [...widgets.map(({ id }) => id), null]) {
            for (const entry of draft.container(space.id, widgetId)) {
                const item = shownAs(draft, entry.item);
                if (item === undefined) continue;
                if (item.startsWith("folder:")) standing.add(item);
                sidebar.entries.push({
                    spaceId: space.id,
                    item,
                    widgetId,
                    orderKey: entry.orderKey,
                });
            }
        }
        const hidden = draft.state.entries
            .filter((entry) => entry.spaceId === space.id && entry.hidden && draft.sees(entry.item))
            .filter((entry) => draft.entry(space.id, entry.item) !== undefined)
            .map(({ item }) => item)
            .sort(compare);
        for (const item of hidden) sidebar.hidden.push({ spaceId: space.id, item });
        const splits = draft.state.splits
            .filter((split) => split.spaceId === space.id && draft.seenHalves(split).length === 2)
            .sort((left, right) => compare(left.id, right.id));
        for (const { id, spaceId, leading, trailing, ratio } of splits) {
            sidebar.splits.push({ id, spaceId, items: [leading, trailing], ratio });
        }
    }
    for (const folder of draft.state.folders) {
        if (standing.has(`folder:${folder.id}`))
            sidebar.folders.push(presentFolder(draft, folder, owner));
    }
    sidebar.folders.sort((left, right) => compare(left.id, right.id));
    return sidebar;
}

/** A folder with the items its person sees. It is theirs alone, and has no picture. */
export function presentFolder(
    draft: SidebarDraft,
    folder: StoredSidebarFolder,
    owner: SidebarOwner,
): SidebarFolder {
    return {
        id: folder.id,
        name: folder.name,
        items: draft
            .folderItems(folder.id)
            .map(({ item }) => item)
            .filter((item) => draft.sees(item)),
        createdBy: owner,
        revision: folder.revision,
        shared: false,
        avatar: null,
    };
}

function shownAs(draft: SidebarDraft, item: string): string | undefined {
    const split = draft.splitAs(item);
    if (split === undefined) return draft.sees(item) ? item : undefined;
    const seen = draft.seenHalves(split);
    return seen.length === 2 ? item : seen[0];
}
