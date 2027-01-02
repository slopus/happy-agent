import { cuid2Schema } from "@slopus/happy-agent-base";
import {
    sidebarIdSchema,
    sidebarWidgetKindSchema,
    type SidebarSplitSide,
    type SidebarWidgetKind,
} from "@slopus/happy-agent-client";
import { type Static, Type } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";

/** The installation's one person, whose layout never becomes a team member's. */
export const STANDALONE_SIDEBAR_OWNER = "standalone";

export const sidebarOwnerSchema = Type.Union([Type.Literal(STANDALONE_SIDEBAR_OWNER), cuid2Schema]);
export type SidebarOwner = Static<typeof sidebarOwnerSchema>;

const mutationId = Type.Union([Type.String(), Type.Null()]);

export const storedSidebarSpaceSchema = Type.Object({
    id: sidebarIdSchema,
    name: Type.String(),
    orderKey: Type.String(),
    /** What the space was made with, so a retry finds it. */
    mutationId,
});
export type StoredSidebarSpace = Static<typeof storedSidebarSpaceSchema>;

export const storedSidebarWidgetSchema = Type.Object({
    id: sidebarIdSchema,
    spaceId: sidebarIdSchema,
    kind: sidebarWidgetKindSchema,
    orderKey: Type.String(),
    mutationId,
});
export type StoredSidebarWidget = Static<typeof storedSidebarWidgetSchema>;

/** Where an item stands in a space: pinned in a widget, in the recents, or hidden. */
export const storedSidebarEntrySchema = Type.Object({
    spaceId: sidebarIdSchema,
    item: Type.String(),
    widgetId: Type.Union([sidebarIdSchema, Type.Null()]),
    orderKey: Type.String(),
    hidden: Type.Boolean(),
});
export type StoredSidebarEntry = Static<typeof storedSidebarEntrySchema>;

/** Two items standing as one. Where it stands is its entry's, `split:<id>`. */
export const storedSidebarSplitSchema = Type.Object({
    id: sidebarIdSchema,
    spaceId: sidebarIdSchema,
    leading: Type.String(),
    trailing: Type.String(),
    ratio: Type.Number(),
    mutationId,
});
export type StoredSidebarSplit = Static<typeof storedSidebarSplitSchema>;

/** Items grouped under one row. Where it stands is its entries', `folder:<id>`. */
export const storedSidebarFolderSchema = Type.Object({
    id: sidebarIdSchema,
    name: Type.String(),
    revision: Type.Integer({ minimum: 1 }),
    mutationId,
});
export type StoredSidebarFolder = Static<typeof storedSidebarFolderSchema>;

export const storedSidebarFolderItemSchema = Type.Object({
    folderId: sidebarIdSchema,
    item: Type.String(),
    orderKey: Type.String(),
});
export type StoredSidebarFolderItem = Static<typeof storedSidebarFolderItemSchema>;

/** Everything kept of one person's layout, whether or not they see each item now. */
export const storedSidebarSchema = Type.Object({
    revision: Type.Integer({ minimum: 1 }),
    spaces: Type.Array(storedSidebarSpaceSchema),
    widgets: Type.Array(storedSidebarWidgetSchema),
    entries: Type.Array(storedSidebarEntrySchema),
    splits: Type.Array(storedSidebarSplitSchema),
    folders: Type.Array(storedSidebarFolderSchema),
    folderItems: Type.Array(storedSidebarFolderItemSchema),
});
export type StoredSidebar = Static<typeof storedSidebarSchema>;

/** Where something goes: `null` first, a name after that one, `undefined` as the change says. */
export type SidebarAfter = string | null | undefined;

/** One change a person makes to their layout. */
export type SidebarChange =
    | {
          readonly type: "createSpace";
          readonly name?: string;
          readonly after?: SidebarAfter;
          readonly mutationId?: string;
      }
    | {
          readonly type: "updateSpace";
          readonly spaceId: string;
          readonly name?: string;
          readonly after?: SidebarAfter;
      }
    | { readonly type: "deleteSpace"; readonly spaceId: string }
    | {
          readonly type: "createWidget";
          readonly spaceId: string;
          readonly kind: SidebarWidgetKind;
          readonly after?: SidebarAfter;
          readonly mutationId?: string;
      }
    | { readonly type: "moveWidget"; readonly widgetId: string; readonly after: string | null }
    | { readonly type: "deleteWidget"; readonly widgetId: string }
    | {
          readonly type: "moveEntry";
          readonly spaceId: string;
          readonly item: string;
          readonly widgetId: string | null;
          readonly after?: SidebarAfter;
      }
    | { readonly type: "removeEntry"; readonly spaceId: string; readonly item: string }
    | { readonly type: "openEntry"; readonly spaceId: string; readonly item: string }
    | {
          readonly type: "createSplit";
          readonly spaceId: string;
          readonly item: string;
          readonly onto: string;
          readonly side: SidebarSplitSide;
          readonly mutationId?: string;
      }
    | {
          readonly type: "updateSplit";
          readonly splitId: string;
          readonly ratio?: number;
          readonly items?: readonly [string, string];
      }
    | { readonly type: "separateSplit"; readonly splitId: string }
    | {
          readonly type: "createFolder";
          readonly spaceId: string;
          readonly name?: string;
          readonly items: readonly string[];
          readonly mutationId?: string;
      }
    | { readonly type: "renameFolder"; readonly folderId: string; readonly name: string }
    | {
          readonly type: "moveFolderItem";
          readonly folderId: string;
          readonly item: string;
          readonly after?: SidebarAfter;
          readonly spaceId?: string;
      }
    | {
          readonly type: "removeFolderItem";
          readonly folderId: string;
          readonly item: string;
          readonly spaceId?: string;
      }
    | { readonly type: "deleteFolder"; readonly folderId: string };

/** One person's layout changed, or what it shows did. */
export interface SidebarUpdatedEvent {
    readonly owner: SidebarOwner;
    readonly revision: number;
    /** It answers no request of this person's: something they did elsewhere, or someone else did. */
    readonly background: boolean;
}
export type SidebarListener = (ctx: Context, event: SidebarUpdatedEvent) => void | Promise<void>;
