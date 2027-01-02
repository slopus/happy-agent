import type { SidebarDraft } from "./SidebarDraft.js";

/**
 * Give each implicit item without a place in a space one at the bottom of its recents, in the order
 * given. An item the person hid there, or one a split or a standing folder places, has its place.
 */
export function fillSidebar(draft: SidebarDraft, implicit: readonly string[]): void {
    for (const { id: spaceId } of draft.spaces()) {
        const placed = new Set<string>();
        for (const entry of draft.state.entries) {
            if (entry.spaceId !== spaceId) continue;
            placed.add(entry.item);
            if (entry.hidden || !entry.item.startsWith("folder:")) continue;
            for (const held of draft.folderItems(entry.item.slice(7))) placed.add(held.item);
        }
        for (const split of draft.state.splits) {
            if (split.spaceId === spaceId) placed.add(split.leading).add(split.trailing);
        }
        const missing = implicit.filter((item) => !placed.has(item));
        if (missing.length > 0) draft.append(spaceId, null, missing);
    }
}
