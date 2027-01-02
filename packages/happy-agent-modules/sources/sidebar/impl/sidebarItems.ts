import { sidebarItemSchema } from "@slopus/happy-agent-client";
import { Value } from "@sinclair/typebox/value";

/** What a first read pins, in order. */
export const HOME_ITEMS = ["nav:activity", "nav:artifacts"] as const;

export type SidebarItemKind =
    | "nav"
    | "bot"
    | "task"
    | "artifact"
    | "vault"
    | "agent"
    | "split"
    | "folder";

export interface ParsedSidebarItem {
    readonly kind: SidebarItemKind;
    readonly id: string;
}

/** An item as its kind and ID, or undefined when it is none. */
export function parseSidebarItem(item: string): ParsedSidebarItem | undefined {
    if (!Value.Check(sidebarItemSchema, item)) return undefined;
    const at = item.indexOf(":");
    return { kind: item.slice(0, at) as SidebarItemKind, id: item.slice(at + 1) };
}

/** Whether the item is two or more items standing as one row, a split or a folder. */
export function isGroupItem(item: string): boolean {
    return item.startsWith("split:") || item.startsWith("folder:");
}
