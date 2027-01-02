import {
    DEFAULT_SIDEBAR_SPLIT_RATIO,
    MAX_SIDEBAR_NAME_LENGTH,
    MAX_SIDEBAR_PINNED,
    MAX_SIDEBAR_SPACES,
    MAX_SIDEBAR_WIDGETS,
} from "@slopus/happy-agent-client";
import { createId } from "@paralleldrive/cuid2";

import type { SidebarAfter, SidebarChange, StoredSidebarWidget } from "../Sidebar.js";
import { SidebarError } from "../SidebarError.js";
import { keysAt, otherHalf, type SidebarDraft } from "./SidebarDraft.js";
import { isGroupItem } from "./sidebarItems.js";
import { sidebarKeysBetween } from "./sidebarOrderKeys.js";

const DEFAULT_FOLDER_NAME = "Folder";

/**
 * Work one change into the draft, or throw the `SidebarError` it is refused with. Returns the ID of
 * the space, widget, split, or folder it made, or found again by its `mutationId`.
 */
export function applySidebarChange(draft: SidebarDraft, change: SidebarChange): string | undefined {
    switch (change.type) {
        case "createSpace":
            return createSpace(draft, change);
        case "updateSpace": {
            const space = draft.space(change.spaceId);
            if (change.after !== undefined) move(draft.spaces(), space, change.after);
            if (change.name !== undefined) space.name = sidebarName(change.name);
            return undefined;
        }
        case "deleteSpace":
            if (!draft.state.spaces.some(({ id }) => id === change.spaceId)) return undefined;
            if (draft.state.spaces.length === 1) {
                throw new SidebarError("last_space", "The last space cannot be deleted.");
            }
            draft.dropSpace(change.spaceId);
            return undefined;
        case "createWidget":
            return createWidget(draft, change);
        case "moveWidget": {
            const widget = requireWidget(draft, change.widgetId);
            move(draft.widgets(widget.spaceId), widget, change.after);
            return undefined;
        }
        case "deleteWidget":
            deleteWidget(draft, change.widgetId);
            return undefined;
        case "moveEntry":
            moveEntry(draft, change);
            return undefined;
        case "removeEntry":
            removeEntry(draft, change.spaceId, change.item);
            return undefined;
        case "openEntry":
            draft.space(change.spaceId);
            requireSeen(draft, change.spaceId, change.item);
            openEntry(draft, change.spaceId, change.item);
            return undefined;
        case "createSplit":
            return createSplit(draft, change);
        case "updateSplit": {
            const split = draft.state.splits.find(({ id }) => id === change.splitId);
            if (split === undefined) throw notFound("split");
            if (change.items !== undefined) {
                const [leading, trailing] = change.items;
                const same = split.leading === leading && split.trailing === trailing;
                if (!same && (split.leading !== trailing || split.trailing !== leading)) {
                    throw new SidebarError("conflict", "The items are not this split's own two.");
                }
                split.leading = leading;
                split.trailing = trailing;
            }
            if (change.ratio !== undefined) split.ratio = change.ratio;
            return undefined;
        }
        case "separateSplit": {
            const split = draft.state.splits.find(({ id }) => id === change.splitId);
            if (split !== undefined) draft.separate(split, split.leading);
            return undefined;
        }
        case "createFolder":
            return createFolder(draft, change);
        case "renameFolder":
            requireFolder(draft, change.folderId).name = sidebarName(change.name);
            return undefined;
        case "moveFolderItem":
            moveFolderItem(draft, change);
            return undefined;
        case "removeFolderItem":
            removeFolderItem(draft, change);
            return undefined;
        case "deleteFolder":
            deleteFolder(draft, change.folderId);
            return undefined;
    }
}

/** A name as it is kept: trimmed, 1 to 64 characters, no control characters. */
export function sidebarName(value: string): string {
    const name = value.trim();
    const length = Array.from(name).length;
    if (length === 0 || length > MAX_SIDEBAR_NAME_LENGTH || /\p{Cc}/u.test(name)) {
        throw new SidebarError(
            "invalid_request",
            `A name is 1 to ${String(MAX_SIDEBAR_NAME_LENGTH)} characters without control characters.`,
        );
    }
    return name;
}

/** On top of the recents, only when the item has no place in the space or is hidden there. */
export function openEntry(draft: SidebarDraft, spaceId: string, item: string): void {
    if (draft.entry(spaceId, draft.standing(spaceId, item))?.hidden === false) return;
    draft.place(spaceId, null, [item], null);
}

function createSpace(
    draft: SidebarDraft,
    change: Extract<SidebarChange, { type: "createSpace" }>,
): string {
    const made = madeBefore(draft.state.spaces, change.mutationId);
    if (made !== undefined) return made;
    const spaces = draft.spaces();
    if (spaces.length >= MAX_SIDEBAR_SPACES) {
        throw new SidebarError(
            "too_many_spaces",
            `A sidebar holds at most ${String(MAX_SIDEBAR_SPACES)} spaces.`,
        );
    }
    const id = createId();
    draft.state.spaces.push({
        id,
        name: change.name === undefined ? unusedName(draft) : sidebarName(change.name),
        orderKey: newKey(spaces, change.after),
        mutationId: change.mutationId ?? null,
    });
    draft.state.widgets.push({
        id: createId(),
        spaceId: id,
        kind: "list",
        orderKey: sidebarKeysBetween(null, null, 1)[0]!,
        mutationId: null,
    });
    return id;
}

/** "Space N", from the number the new space makes up to the first no space is called. */
function unusedName(draft: SidebarDraft): string {
    for (let number = draft.state.spaces.length + 1; ; number += 1) {
        const name = `Space ${String(number)}`;
        if (!draft.state.spaces.some((space) => space.name === name)) return name;
    }
}

function createWidget(
    draft: SidebarDraft,
    change: Extract<SidebarChange, { type: "createWidget" }>,
): string {
    const made = madeBefore(draft.state.widgets, change.mutationId);
    if (made !== undefined) return made;
    draft.space(change.spaceId);
    const widgets = draft.widgets(change.spaceId);
    if (widgets.length >= MAX_SIDEBAR_WIDGETS) {
        throw new SidebarError(
            "too_many_widgets",
            `A space holds at most ${String(MAX_SIDEBAR_WIDGETS)} groups.`,
        );
    }
    const id = createId();
    draft.state.widgets.push({
        id,
        spaceId: change.spaceId,
        kind: change.kind,
        orderKey: newKey(widgets, change.after),
        mutationId: change.mutationId ?? null,
    });
    return id;
}

function deleteWidget(draft: SidebarDraft, widgetId: string): void {
    const widget = draft.state.widgets.find(({ id }) => id === widgetId);
    if (widget === undefined) return;
    const held = draft.container(widget.spaceId, widgetId).map(({ item }) => item);
    draft.place(widget.spaceId, null, held, null);
    // An entry passed over keeps its key and falls back to the recents with the widget gone.
    for (const entry of draft.state.entries) {
        if (entry.widgetId === widgetId) entry.widgetId = null;
    }
    draft.state.widgets = draft.state.widgets.filter(({ id }) => id !== widgetId);
}

function moveEntry(
    draft: SidebarDraft,
    { spaceId, item, widgetId, after }: Extract<SidebarChange, { type: "moveEntry" }>,
): void {
    draft.space(spaceId);
    const widget = widgetId === null ? undefined : requireWidget(draft, widgetId, spaceId);
    requireSeen(draft, spaceId, item);
    if (widget !== undefined) requireList(widget, isGroupItem(item));
    if (after === item) {
        throw new SidebarError("conflict", "An item cannot be placed after itself.");
    }
    const folder = draft.folderOf(spaceId, item);
    if (folder !== undefined) {
        draft.leaveFolder(folder.id, item);
        draft.drop(spaceId, item);
    }
    let anchor = after;
    const split = draft.splitOf(spaceId, item);
    if (split !== undefined) {
        const other = otherHalf(split, item);
        if (anchor === `split:${split.id}`) anchor = other;
        draft.takeOut(spaceId, item);
    }
    const current = draft.entry(spaceId, item);
    const here = current !== undefined && !current.hidden && current.widgetId === widgetId;
    if (widget !== undefined && !here) {
        const joined = draft.splitAs(item);
        draft.requireRoom(widget, joined === undefined ? 1 : draft.seenHalves(joined).length);
    }
    if (anchor === undefined) {
        if (here) return;
        // From elsewhere: last in a widget, first in the recents.
        if (widgetId === null) draft.place(spaceId, null, [item], null);
        else draft.append(spaceId, widgetId, [item]);
        return;
    }
    draft.place(
        spaceId,
        widgetId,
        [item],
        anchor === null ? null : draft.standing(spaceId, anchor),
    );
}

function removeEntry(draft: SidebarDraft, spaceId: string, item: string): void {
    draft.space(spaceId);
    const folder = draft.folderOf(spaceId, item);
    if (folder !== undefined) {
        const key = draft.entry(spaceId, `folder:${folder.id}`)?.orderKey ?? "5";
        draft.leaveFolder(folder.id, item);
        draft.hide(spaceId, item, key);
        return;
    }
    const whole = draft.splitAs(item);
    if (whole?.spaceId === spaceId) {
        const key = draft.entry(spaceId, item)?.orderKey ?? "5";
        draft.dissolve(whole, whole.leading);
        for (const half of [whole.leading, whole.trailing]) draft.hide(spaceId, half, key);
        return;
    }
    draft.takeOutOfSplit(spaceId, item);
    const entry = draft.entry(spaceId, item);
    if (entry !== undefined) {
        if (!entry.hidden) draft.hide(spaceId, item, entry.orderKey);
        return;
    }
    // Clients may draw an item that has no entry; removing it makes one, hidden.
    if (item.startsWith("split:") || !draft.sees(item)) return;
    const recents = draft.container(spaceId, null);
    draft.hide(spaceId, item, keysAt(recents, recents.length, 1)[0]!);
}

function createSplit(
    draft: SidebarDraft,
    change: Extract<SidebarChange, { type: "createSplit" }>,
): string {
    const made = madeBefore(draft.state.splits, change.mutationId);
    if (made !== undefined) return made;
    const { spaceId, item, onto } = change;
    draft.space(spaceId);
    if (item === onto || isGroupItem(item) || isGroupItem(onto)) {
        throw new SidebarError("conflict", "Only two different single items stand side by side.");
    }
    requireSeen(draft, spaceId, item);
    requireSeen(draft, spaceId, onto);
    const kept = draft.splitOf(spaceId, onto);
    if (kept !== undefined) {
        if (draft.seenHalves(kept).length > 1) {
            throw new SidebarError("conflict", "That item already stands beside another.");
        }
        // The person sees only this half, as a plain item; the other keeps a place right after.
        draft.separate(kept, onto);
    }
    const folder = draft.folderOf(spaceId, item);
    if (folder !== undefined) draft.leaveFolder(folder.id, item);
    else draft.takeOutOfSplit(spaceId, item);
    const place = draft.entry(spaceId, onto);
    if (place === undefined || place.hidden) {
        throw new SidebarError("conflict", "There is nothing at that place to stand beside.");
    }
    if (place.widgetId !== null) {
        const widget = requireWidget(draft, place.widgetId, spaceId);
        requireList(widget, true);
        const joins = !draft.container(spaceId, widget.id).some((entry) => entry.item === item);
        if (joins) draft.requireRoom(widget, 1);
    }
    const id = createId();
    draft.drop(spaceId, item);
    draft.drop(spaceId, onto);
    draft.put(spaceId, `split:${id}`, place.widgetId, place.orderKey);
    draft.state.splits.push({
        id,
        spaceId,
        leading: change.side === "leading" ? item : onto,
        trailing: change.side === "leading" ? onto : item,
        ratio: DEFAULT_SIDEBAR_SPLIT_RATIO,
        mutationId: change.mutationId ?? null,
    });
    return id;
}

function createFolder(
    draft: SidebarDraft,
    change: Extract<SidebarChange, { type: "createFolder" }>,
): string {
    const made = madeBefore(draft.state.folders, change.mutationId);
    if (made !== undefined) return made;
    const { spaceId, items } = change;
    draft.space(spaceId);
    const name = change.name === undefined ? DEFAULT_FOLDER_NAME : sidebarName(change.name);
    if (items.length > MAX_SIDEBAR_PINNED) throw folderFull();
    if (items.some(isGroupItem) || new Set(items).size !== items.length) {
        throw new SidebarError("conflict", "A folder holds single items, each once.");
    }
    for (const item of items) requireSeen(draft, spaceId, item);

    // Where the first stood, its split's place included.
    const first = items[0];
    const slot =
        first === undefined || draft.folderOf(spaceId, first) !== undefined
            ? undefined
            : structuredClone(draft.entry(spaceId, draft.standing(spaceId, first)));
    for (const item of items) {
        draft.takeOut(spaceId, item);
        draft.leaveFolders(item);
    }
    const id = createId();
    draft.state.folders.push({ id, name, revision: 1, mutationId: change.mutationId ?? null });
    sidebarKeysBetween(null, null, items.length).forEach((orderKey, index) => {
        draft.state.folderItems.push({ folderId: id, item: items[index]!, orderKey });
    });
    const folder = `folder:${id}`;
    const widget = draft.state.widgets.find((candidate) => candidate.id === slot?.widgetId);
    if (slot === undefined || slot.hidden || (widget !== undefined && widget.kind !== "list")) {
        draft.place(spaceId, null, [folder], null);
        return id;
    }
    // What still stands there is the other half of a split the first was in: go right after it.
    const taken = draft
        .container(spaceId, slot.widgetId)
        .find((entry) => entry.orderKey === slot.orderKey);
    if (taken === undefined) draft.put(spaceId, folder, slot.widgetId, slot.orderKey);
    else draft.place(spaceId, slot.widgetId, [folder], taken.item);
    return id;
}

function moveFolderItem(
    draft: SidebarDraft,
    { folderId, item, after, spaceId }: Extract<SidebarChange, { type: "moveFolderItem" }>,
): void {
    requireFolder(draft, folderId);
    if (spaceId !== undefined) draft.space(spaceId);
    if (isGroupItem(item)) {
        throw new SidebarError("conflict", "A folder holds single items only.");
    }
    if (!draft.sees(item)) throw notFound("item");
    const held = draft.folderItems(folderId);
    const moving = held.find((candidate) => candidate.item === item);
    if (moving === undefined && held.length >= MAX_SIDEBAR_PINNED) throw folderFull();
    const row = moving ?? { folderId, item, orderKey: "" };
    move(held, row, after, (candidate) => candidate.item);
    if (moving === undefined) draft.state.folderItems.push(row);
    draft.leaveFolders(item, folderId);
    if (spaceId !== undefined) draft.takeOut(spaceId, item);
}

function removeFolderItem(
    draft: SidebarDraft,
    { folderId, item, spaceId }: Extract<SidebarChange, { type: "removeFolderItem" }>,
): void {
    requireFolder(draft, folderId);
    if (spaceId !== undefined) draft.space(spaceId);
    if (!draft.folderItems(folderId).some((held) => held.item === item)) return;
    draft.leaveFolder(folderId, item);
    if (spaceId === undefined || !draft.sees(item)) return;
    const folder = draft.entry(spaceId, `folder:${folderId}`);
    if (folder === undefined || folder.hidden) return;
    if (draft.splitOf(spaceId, item) !== undefined) return;
    draft.place(spaceId, folder.widgetId, [item], `folder:${folderId}`);
}

function deleteFolder(draft: SidebarDraft, folderId: string): void {
    if (draft.folder(folderId) === undefined) return;
    const items = draft
        .folderItems(folderId)
        .map(({ item }) => item)
        .filter((item) => draft.sees(item));
    const places = draft.state.entries.filter(
        (entry) => entry.item === `folder:${folderId}` && !entry.hidden,
    );
    // Its items must be out of it before they can stand anywhere themselves.
    draft.state.folderItems = draft.state.folderItems.filter((held) => held.folderId !== folderId);
    for (const { spaceId, widgetId } of places) {
        draft.place(
            spaceId,
            widgetId,
            items.filter((item) => draft.splitOf(spaceId, item) === undefined),
            `folder:${folderId}`,
        );
    }
    draft.dropFolder(folderId);
}

type Row = { id?: string; item?: string; orderKey: string };

/** The key of something new among rows in order: last when `after` is left out. */
function newKey(rows: readonly (Row & { id: string })[], after: SidebarAfter): string {
    const row = { id: "", orderKey: "" };
    move(rows, row, after);
    return row.orderKey;
}

/**
 * Give a row the key for its place among rows in order. Left out, `after` leaves one of them where
 * it is and puts a new one last. A row already right there keeps its key.
 */
function move<T extends Row>(
    rows: readonly T[],
    row: T,
    after: SidebarAfter,
    name: (row: T) => string = (candidate) => candidate.id!,
): void {
    const at = rows.indexOf(row);
    if (after === undefined && at >= 0) return;
    const others = rows.filter((other) => other !== row);
    const index =
        after === undefined
            ? others.length
            : after === null
              ? 0
              : others.findIndex((other) => name(other) === after) + 1;
    if (typeof after === "string" && index === 0) {
        throw new SidebarError("conflict", "What to place it after is not there.");
    }
    if (index === at) return;
    row.orderKey = keysAt(others, index, 1)[0]!;
}

function madeBefore(
    rows: readonly { readonly id: string; readonly mutationId: string | null }[],
    mutationId: string | undefined,
): string | undefined {
    if (mutationId === undefined) return undefined;
    return rows.find((row) => row.mutationId === mutationId)?.id;
}

function requireWidget(
    draft: SidebarDraft,
    widgetId: string,
    spaceId?: string,
): StoredSidebarWidget {
    const widget = draft.state.widgets.find(({ id }) => id === widgetId);
    if (widget === undefined || (spaceId !== undefined && widget.spaceId !== spaceId)) {
        throw notFound("group");
    }
    return widget;
}

function requireFolder(draft: SidebarDraft, folderId: string) {
    const folder = draft.folder(folderId);
    if (folder === undefined) throw notFound("folder");
    return folder;
}

function requireSeen(draft: SidebarDraft, spaceId: string, item: string): void {
    // A split belongs to one space.
    const elsewhere = item.startsWith("split:") && draft.splitAs(item)?.spaceId !== spaceId;
    if (elsewhere || !draft.sees(item)) throw notFound("item");
}

function requireList(widget: StoredSidebarWidget, group: boolean): void {
    if (!group || widget.kind === "list") return;
    throw new SidebarError("not_a_list", "Splits and folders stand in a list or the recents.");
}

function folderFull(): SidebarError {
    return new SidebarError(
        "too_many_pinned",
        `A folder holds at most ${String(MAX_SIDEBAR_PINNED)} items.`,
    );
}

function notFound(what: string): SidebarError {
    return new SidebarError("not_found", `The sidebar ${what} was not found.`);
}
