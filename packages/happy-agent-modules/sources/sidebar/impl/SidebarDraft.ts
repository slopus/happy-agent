import { MAX_SIDEBAR_AVATARS, MAX_SIDEBAR_PINNED } from "@slopus/happy-agent-client";

import type {
    StoredSidebar,
    StoredSidebarEntry,
    StoredSidebarFolder,
    StoredSidebarFolderItem,
    StoredSidebarSpace,
    StoredSidebarSplit,
    StoredSidebarWidget,
} from "../Sidebar.js";
import { SidebarError } from "../SidebarError.js";
import { sidebarKeysBetween, sidebarKeysHaveRoom } from "./sidebarOrderKeys.js";

type Keyed = { orderKey: string };

/**
 * One person's layout while a change is worked out. It is a copy: a change that is refused half way
 * is thrown away with its draft, and only a finished one is compared with what is stored and saved.
 *
 * An item's own entry is *passed over* while something else places the item in that space: the split
 * it is half of, or a folder standing there that holds it. The entry is kept, so an item whose
 * folder leaves the space is back where it was.
 */
export class SidebarDraft {
    readonly state: StoredSidebar;
    readonly #sees: ReadonlySet<string>;

    /** `sees` names the plain items the person sees now, among those the layout or change names. */
    constructor(state: StoredSidebar, sees: ReadonlySet<string>) {
        this.state = structuredClone(state);
        this.#sees = sees;
    }

    /** The draft as it was saved, with the revisions it was given, for the same person. */
    saved(state: StoredSidebar): SidebarDraft {
        return new SidebarDraft(state, this.#sees);
    }

    /** Whether the person sees the item now: for a split either half, for a folder that it exists. */
    sees(item: string): boolean {
        if (item.startsWith("folder:")) return this.folder(item.slice(7)) !== undefined;
        const split = this.splitAs(item);
        return split === undefined ? this.#sees.has(item) : this.seenHalves(split).length > 0;
    }

    spaces(): StoredSidebarSpace[] {
        return this.state.spaces.sort(byOrder((space) => space.id));
    }

    space(spaceId: string): StoredSidebarSpace {
        const space = this.state.spaces.find(({ id }) => id === spaceId);
        if (space === undefined) {
            throw new SidebarError("not_found", "The sidebar space was not found.");
        }
        return space;
    }

    widgets(spaceId: string): StoredSidebarWidget[] {
        return this.state.widgets
            .filter((widget) => widget.spaceId === spaceId)
            .sort(byOrder((widget) => widget.id));
    }

    folder(folderId: string): StoredSidebarFolder | undefined {
        return this.state.folders.find(({ id }) => id === folderId);
    }

    /** A folder's items in its order, seen or not. */
    folderItems(folderId: string): StoredSidebarFolderItem[] {
        return this.state.folderItems
            .filter((item) => item.folderId === folderId)
            .sort(byOrder((item) => item.item));
    }

    /** The split an entry stands as. */
    splitAs(item: string): StoredSidebarSplit | undefined {
        if (!item.startsWith("split:")) return undefined;
        return this.state.splits.find(({ id }) => id === item.slice(6));
    }

    /** The split of the space that `item` is half of. */
    splitOf(spaceId: string, item: string): StoredSidebarSplit | undefined {
        return this.state.splits.find(
            (split) =>
                split.spaceId === spaceId && (split.leading === item || split.trailing === item),
        );
    }

    seenHalves(split: StoredSidebarSplit): string[] {
        return [split.leading, split.trailing].filter((item) => this.#sees.has(item));
    }

    /** The folder standing in the space, not hidden there, that holds `item`. */
    folderOf(spaceId: string, item: string): StoredSidebarFolder | undefined {
        return this.state.folders.find(
            (folder) =>
                this.state.folderItems.some(
                    (held) => held.folderId === folder.id && held.item === item,
                ) &&
                this.state.entries.some(
                    (entry) =>
                        entry.spaceId === spaceId &&
                        entry.item === `folder:${folder.id}` &&
                        !entry.hidden,
                ),
        );
    }

    /** Where the item stands by itself in the space, hidden or not; not one passed over. */
    entry(spaceId: string, item: string): StoredSidebarEntry | undefined {
        if (
            this.splitOf(spaceId, item) !== undefined ||
            this.folderOf(spaceId, item) !== undefined
        ) {
            return undefined;
        }
        return this.#stored(spaceId, item);
    }

    /** What stands where `item` does: the split or folder that places it, or itself. */
    standing(spaceId: string, item: string): string {
        const split = this.splitOf(spaceId, item);
        if (split !== undefined) return `split:${split.id}`;
        const folder = this.folderOf(spaceId, item);
        return folder === undefined ? item : `folder:${folder.id}`;
    }

    /** What stands in a widget, or in the recents for `null`, in order, seen or not. */
    container(spaceId: string, widgetId: string | null): StoredSidebarEntry[] {
        return this.state.entries
            .filter(
                (entry) =>
                    entry.spaceId === spaceId &&
                    entry.widgetId === widgetId &&
                    !entry.hidden &&
                    this.entry(spaceId, entry.item) !== undefined,
            )
            .sort(byOrder((entry) => entry.item));
    }

    /** Whether the person is shown the item in the space, by itself, in a split, or in a folder. */
    shows(spaceId: string, item: string): boolean {
        return (
            this.sees(item) && this.entry(spaceId, this.standing(spaceId, item))?.hidden === false
        );
    }

    /**
     * Put items in a place, in the order given, after `anchor`: `null` first, `"last"` last, else
     * the item named. One already standing right there keeps its key, so nothing is written.
     */
    place(
        spaceId: string,
        widgetId: string | null,
        items: readonly string[],
        anchor: string | null,
    ): void {
        const here = this.container(spaceId, widgetId);
        const others = here.filter((entry) => !items.includes(entry.item));
        const at = anchor === null ? 0 : others.findIndex(({ item }) => item === anchor) + 1;
        if (anchor !== null && at === 0) {
            throw new SidebarError("conflict", "The item to place it after is not there.");
        }
        if (
            items.length === 1 &&
            here.findIndex(({ item }) => item === items[0]) === at &&
            here.length > others.length
        ) {
            return;
        }
        const keys = keysAt(others, at, items.length);
        items.forEach((item, index) => this.put(spaceId, item, widgetId, keys[index]!));
    }

    /** Put items at the end of a place, in the order given. */
    append(spaceId: string, widgetId: string | null, items: readonly string[]): void {
        const last = this.container(spaceId, widgetId)
            .filter((entry) => !items.includes(entry.item))
            .at(-1);
        this.place(spaceId, widgetId, items, last?.item ?? null);
    }

    /** Write where the item stands by itself, shown. */
    put(spaceId: string, item: string, widgetId: string | null, orderKey: string): void {
        this.#write({ spaceId, item, widgetId, orderKey, hidden: false });
    }

    /** Take the item out of the space until something shows it again. */
    hide(spaceId: string, item: string, orderKey: string): void {
        this.#write({ spaceId, item, widgetId: null, orderKey, hidden: true });
    }

    /** Forget where the item stands by itself, one passed over included. */
    drop(spaceId: string, item: string): void {
        this.state.entries = this.state.entries.filter(
            (entry) => entry.spaceId !== spaceId || entry.item !== item,
        );
    }

    /** The split is gone; its half `stays` stands where it did, and the other nowhere. */
    dissolve(split: StoredSidebarSplit, stays: string): void {
        const entry = this.#stored(split.spaceId, `split:${split.id}`);
        this.state.splits = this.state.splits.filter(({ id }) => id !== split.id);
        this.drop(split.spaceId, `split:${split.id}`);
        if (entry !== undefined) this.#write({ ...entry, item: stays });
    }

    /** The split is gone; `first` stands where it did, and its other half right after. */
    separate(split: StoredSidebarSplit, first: string): void {
        this.dissolve(split, first);
        const entry = this.entry(split.spaceId, first);
        if (entry === undefined) return;
        this.place(split.spaceId, entry.widgetId, [otherHalf(split, first)], first);
    }

    /** Take the item out of every place of its own in the space, its split included. */
    takeOut(spaceId: string, item: string): void {
        this.takeOutOfSplit(spaceId, item);
        this.drop(spaceId, item);
    }

    /** Dissolve the split the item is half of in the space, if any; the other half stays. */
    takeOutOfSplit(spaceId: string, item: string): void {
        const split = this.splitOf(spaceId, item);
        if (split !== undefined) this.dissolve(split, otherHalf(split, item));
    }

    leaveFolder(folderId: string, item: string): void {
        this.state.folderItems = this.state.folderItems.filter(
            (held) => held.folderId !== folderId || held.item !== item,
        );
    }

    /** Take the item out of every folder but one. */
    leaveFolders(item: string, except?: string): void {
        this.state.folderItems = this.state.folderItems.filter(
            (held) => held.item !== item || held.folderId === except,
        );
    }

    /** What an entry counts toward a widget's limit: a split as the halves the person sees. */
    weight(entry: StoredSidebarEntry): number {
        const split = this.splitAs(entry.item);
        if (split !== undefined) return this.seenHalves(split).length;
        return this.sees(entry.item) ? 1 : 0;
    }

    /** Refuse one more item, or a split's two, where no more fit. */
    requireRoom(widget: StoredSidebarWidget, joining: number): void {
        const pinned = this.container(widget.spaceId, widget.id).reduce(
            (total, entry) => total + this.weight(entry),
            0,
        );
        if (pinned + joining > MAX_SIDEBAR_PINNED) {
            throw new SidebarError(
                "too_many_pinned",
                `One group holds at most ${String(MAX_SIDEBAR_PINNED)} items.`,
            );
        }
        if (widget.kind === "avatars" && pinned >= MAX_SIDEBAR_AVATARS) {
            throw new SidebarError(
                "too_many_avatars",
                `Large avatars hold at most ${String(MAX_SIDEBAR_AVATARS)} items.`,
            );
        }
    }

    /** Everything of the space goes, with the folders that stood nowhere else. */
    dropSpace(spaceId: string): void {
        const folders = new Set(
            this.state.entries
                .filter((entry) => entry.spaceId === spaceId && entry.item.startsWith("folder:"))
                .map((entry) => entry.item),
        );
        for (const key of ["entries", "widgets", "splits"] as const) {
            (this.state[key] as { spaceId: string }[]) = this.state[key].filter(
                (row: { spaceId: string }) => row.spaceId !== spaceId,
            );
        }
        this.state.spaces = this.state.spaces.filter(({ id }) => id !== spaceId);
        for (const item of folders) {
            if (this.state.entries.some((entry) => entry.item === item)) continue;
            this.dropFolder(item.slice(7));
        }
    }

    dropFolder(folderId: string): void {
        this.state.folders = this.state.folders.filter(({ id }) => id !== folderId);
        this.state.folderItems = this.state.folderItems.filter(
            (held) => held.folderId !== folderId,
        );
        this.state.entries = this.state.entries.filter(
            (entry) => entry.item !== `folder:${folderId}`,
        );
    }

    #stored(spaceId: string, item: string): StoredSidebarEntry | undefined {
        return this.state.entries.find((entry) => entry.spaceId === spaceId && entry.item === item);
    }

    #write(entry: StoredSidebarEntry): void {
        this.drop(entry.spaceId, entry.item);
        this.state.entries.push(entry);
    }
}

export function otherHalf(split: StoredSidebarSplit, item: string): string {
    return split.leading === item ? split.trailing : split.leading;
}

/**
 * `count` keys for the place at `index` among rows in order. Two rows may share a key, such as one
 * that came back from a folder; they are then all given fresh ones, in the order they stand in.
 */
export function keysAt(rows: readonly Keyed[], index: number, count: number): string[] {
    const around = (): [string | null, string | null] => [
        rows[index - 1]?.orderKey ?? null,
        rows[index]?.orderKey ?? null,
    ];
    if (!sidebarKeysHaveRoom(...around())) {
        const fresh = sidebarKeysBetween(null, null, rows.length);
        rows.forEach((row, at) => {
            row.orderKey = fresh[at]!;
        });
    }
    return sidebarKeysBetween(...around(), count);
}

/** Rows by their key, and by name where two share one. */
export function byOrder<Row extends Keyed>(name: (row: Row) => string) {
    return (left: Row, right: Row): number =>
        compare(left.orderKey, right.orderKey) || compare(name(left), name(right));
}

export function compare(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}
