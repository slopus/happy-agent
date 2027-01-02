import type { SidebarDraft } from "./SidebarDraft.js";

/**
 * Put the item on top of the recents of every space, with the split or folder it stands in, and
 * show it again where it was hidden. Where it is pinned it stays.
 */
export function raiseInSidebar(draft: SidebarDraft, item: string): void {
    for (const { id: spaceId } of draft.spaces()) {
        const standing = draft.standing(spaceId, item);
        const entry = draft.entry(spaceId, standing);
        if (entry !== undefined && !entry.hidden && entry.widgetId !== null) continue;
        draft.place(spaceId, null, [standing], null);
    }
}
