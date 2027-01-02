/**
 * The sidebar layout: what one person pinned, the order they put it in, and the recents below. The
 * daemon keeps it and makes every order key; clients say where something goes and draw the answer.
 * It is independent of the order of bots, tasks, projects, workspaces, and Surfaces.
 */

import { type Static, Type } from "@sinclair/typebox";

import { eventCursorSchema, mutationIdSchema } from "./common.js";

export const MAX_SIDEBAR_SPACES = 24;
/** Widgets in one space. */
export const MAX_SIDEBAR_WIDGETS = 16;
/** Items in one widget, a split counting as its two, and in one folder. */
export const MAX_SIDEBAR_PINNED = 96;
/** Items in an `avatars` widget. */
export const MAX_SIDEBAR_AVATARS = 3;
/** A space's or folder's name, in characters, once trimmed. */
export const MAX_SIDEBAR_NAME_LENGTH = 64;
/** The leading half's share of a split's width. */
export const MIN_SIDEBAR_SPLIT_RATIO = 0.2;
export const MAX_SIDEBAR_SPLIT_RATIO = 0.8;
export const DEFAULT_SIDEBAR_SPLIT_RATIO = 0.5;

const ID = "[a-z][a-z0-9]{1,95}";

export const sidebarIdSchema = Type.String({ pattern: `^${ID}$` });
export type SidebarId = Static<typeof sidebarIdSchema>;

/** What an entry stands for: one of the app's pages, or a thing by its own ID. */
export const sidebarItemSchema = Type.String({
    pattern: `^(nav:(activity|artifacts)|(bot|task|artifact|vault|agent|split|folder):${ID})$`,
});
export type SidebarItem = Static<typeof sidebarItemSchema>;

export const sidebarWidgetKindSchema = Type.Union([
    Type.Literal("list"),
    Type.Literal("icons"),
    Type.Literal("avatars"),
]);
export type SidebarWidgetKind = Static<typeof sidebarWidgetKindSchema>;

export const sidebarWidgetSchema = Type.Object({
    id: Type.String(),
    kind: sidebarWidgetKindSchema,
    orderKey: Type.String(),
});
export type SidebarWidget = Static<typeof sidebarWidgetSchema>;

export const sidebarSpaceSchema = Type.Object({
    id: Type.String(),
    name: Type.String(),
    orderKey: Type.String(),
    /** In order. */
    widgets: Type.Array(sidebarWidgetSchema),
});
export type SidebarSpace = Static<typeof sidebarSpaceSchema>;

export const sidebarEntrySchema = Type.Object({
    spaceId: Type.String(),
    item: Type.String(),
    /** The widget the item is pinned in; `null` is the space's recents. */
    widgetId: Type.Union([Type.String(), Type.Null()]),
    orderKey: Type.String(),
});
export type SidebarEntry = Static<typeof sidebarEntrySchema>;

export const sidebarSplitSchema = Type.Object({
    id: Type.String(),
    spaceId: Type.String(),
    /** Leading, then trailing. */
    items: Type.Tuple([Type.String(), Type.String()]),
    ratio: Type.Number(),
});
export type SidebarSplit = Static<typeof sidebarSplitSchema>;

export const sidebarFolderSchema = Type.Object({
    id: Type.String(),
    name: Type.String(),
    /** In the folder's order, those the person sees. */
    items: Type.Array(Type.String()),
    createdBy: Type.String(),
    revision: Type.Integer(),
    /** Whether someone else has it too; always `false` from Happy Agent. */
    shared: Type.Boolean(),
    /** The folder's picture; always `null` from Happy Agent. */
    avatar: Type.Unknown(),
});
export type SidebarFolder = Static<typeof sidebarFolderSchema>;

const sidebarProperties = {
    /** In order. */
    spaces: Type.Array(sidebarSpaceSchema),
    /** By space, then widget, then the person's order; the recents come last. */
    entries: Type.Array(sidebarEntrySchema),
    /** What the person removed from a space. */
    hidden: Type.Array(Type.Object({ spaceId: Type.String(), item: Type.String() })),
    splits: Type.Array(sidebarSplitSchema),
    folders: Type.Array(sidebarFolderSchema),
    /** Always empty from Happy Agent. */
    links: Type.Array(Type.Unknown()),
    /** Moves on with every change; keep the sidebar with the greatest one. */
    revision: Type.Integer(),
} as const;

/** The whole layout of one person. */
export const sidebarSchema = Type.Object(sidebarProperties);
export type Sidebar = Static<typeof sidebarSchema>;

/** `GET /v0/sidebar` */
export const sidebarResponseSchema = Type.Object({
    ...sidebarProperties,
    /** Captured before the layout was read; follow events after it. */
    cursor: eventCursorSchema,
});
export type SidebarResponse = Static<typeof sidebarResponseSchema>;

/** What a change answers: the layout after it, and the ID of what it made, if anything. */
export const sidebarChangeResponseSchema = Type.Object({
    ...sidebarProperties,
    spaceId: Type.Optional(Type.String()),
    widgetId: Type.Optional(Type.String()),
    splitId: Type.Optional(Type.String()),
    folderId: Type.Optional(Type.String()),
});
export type SidebarChangeResponse = Static<typeof sidebarChangeResponseSchema>;

/** `GET /v0/sidebar/folders/:folderId` */
export const sidebarFolderResponseSchema = Type.Object({
    folder: sidebarFolderSchema,
    /** Where it stands, hidden places aside. */
    placed: Type.Array(
        Type.Object({
            spaceId: Type.String(),
            widgetId: Type.Union([Type.String(), Type.Null()]),
        }),
    ),
    /** Always `false` from Happy Agent. */
    canShare: Type.Boolean(),
});
export type SidebarFolderResponse = Static<typeof sidebarFolderResponseSchema>;

const mutation = { mutationId: Type.Optional(mutationIdSchema) } as const;
/** `null` is first; left out, each request says what happens. */
const after = <Schema extends typeof sidebarIdSchema | typeof sidebarItemSchema>(schema: Schema) =>
    Type.Optional(Type.Union([schema, Type.Null()]));
const nameSchema = Type.String({ maxLength: 512 });

/** The body of a change that says nothing more, such as a delete. */
export const sidebarMutationRequestSchema = Type.Object(mutation, { additionalProperties: false });
export type SidebarMutationRequest = Static<typeof sidebarMutationRequestSchema>;

/** `POST /v0/sidebar/spaces` */
export const createSidebarSpaceRequestSchema = Type.Object(
    { ...mutation, name: Type.Optional(nameSchema), afterSpaceId: after(sidebarIdSchema) },
    { additionalProperties: false },
);
export type CreateSidebarSpaceRequest = Static<typeof createSidebarSpaceRequestSchema>;

/** `PATCH /v0/sidebar/spaces/:spaceId` */
export const updateSidebarSpaceRequestSchema = createSidebarSpaceRequestSchema;
export type UpdateSidebarSpaceRequest = Static<typeof updateSidebarSpaceRequestSchema>;

/** `POST /v0/sidebar/spaces/:spaceId/widgets` */
export const createSidebarWidgetRequestSchema = Type.Object(
    { ...mutation, kind: sidebarWidgetKindSchema, afterWidgetId: after(sidebarIdSchema) },
    { additionalProperties: false },
);
export type CreateSidebarWidgetRequest = Static<typeof createSidebarWidgetRequestSchema>;

/** `PATCH /v0/sidebar/widgets/:widgetId` */
export const moveSidebarWidgetRequestSchema = Type.Object(
    { ...mutation, afterWidgetId: after(sidebarIdSchema) },
    { additionalProperties: false },
);
export type MoveSidebarWidgetRequest = Static<typeof moveSidebarWidgetRequestSchema>;

/** `POST /v0/sidebar/entries/move` */
export const moveSidebarEntryRequestSchema = Type.Object(
    {
        ...mutation,
        spaceId: sidebarIdSchema,
        item: sidebarItemSchema,
        widgetId: Type.Union([sidebarIdSchema, Type.Null()]),
        afterItem: after(sidebarItemSchema),
    },
    { additionalProperties: false },
);
export type MoveSidebarEntryRequest = Static<typeof moveSidebarEntryRequestSchema>;

/** `POST /v0/sidebar/entries/remove` */
export const removeSidebarEntryRequestSchema = Type.Object(
    { ...mutation, spaceId: sidebarIdSchema, item: sidebarItemSchema },
    { additionalProperties: false },
);
export type RemoveSidebarEntryRequest = Static<typeof removeSidebarEntryRequestSchema>;

/**
 * `POST /v0/sidebar/entries/open`. Without `spaceId` it is a visit, which takes any item and
 * ignores one it does not know.
 */
export const openSidebarEntryRequestSchema = Type.Object(
    {
        ...mutation,
        spaceId: Type.Optional(sidebarIdSchema),
        item: Type.String({ minLength: 1, maxLength: 512 }),
    },
    { additionalProperties: false },
);
export type OpenSidebarEntryRequest = Static<typeof openSidebarEntryRequestSchema>;

export const sidebarSplitSideSchema = Type.Union([
    Type.Literal("leading"),
    Type.Literal("trailing"),
]);
export type SidebarSplitSide = Static<typeof sidebarSplitSideSchema>;

/** `POST /v0/sidebar/splits` */
export const createSidebarSplitRequestSchema = Type.Object(
    {
        ...mutation,
        spaceId: sidebarIdSchema,
        item: sidebarItemSchema,
        onto: sidebarItemSchema,
        side: sidebarSplitSideSchema,
    },
    { additionalProperties: false },
);
export type CreateSidebarSplitRequest = Static<typeof createSidebarSplitRequestSchema>;

/** `PATCH /v0/sidebar/splits/:splitId` */
export const updateSidebarSplitRequestSchema = Type.Object(
    {
        ...mutation,
        ratio: Type.Optional(
            Type.Number({ minimum: MIN_SIDEBAR_SPLIT_RATIO, maximum: MAX_SIDEBAR_SPLIT_RATIO }),
        ),
        items: Type.Optional(Type.Tuple([sidebarItemSchema, sidebarItemSchema])),
    },
    { additionalProperties: false },
);
export type UpdateSidebarSplitRequest = Static<typeof updateSidebarSplitRequestSchema>;

/** `POST /v0/sidebar/folders` */
export const createSidebarFolderRequestSchema = Type.Object(
    {
        ...mutation,
        spaceId: sidebarIdSchema,
        name: Type.Optional(nameSchema),
        items: Type.Optional(Type.Array(sidebarItemSchema, { maxItems: 512 })),
    },
    { additionalProperties: false },
);
export type CreateSidebarFolderRequest = Static<typeof createSidebarFolderRequestSchema>;

/** `PATCH /v0/sidebar/folders/:folderId` */
export const renameSidebarFolderRequestSchema = Type.Object(
    { ...mutation, name: nameSchema },
    { additionalProperties: false },
);
export type RenameSidebarFolderRequest = Static<typeof renameSidebarFolderRequestSchema>;

/** `POST /v0/sidebar/folders/:folderId/items/move` */
export const moveSidebarFolderItemRequestSchema = Type.Object(
    {
        ...mutation,
        item: sidebarItemSchema,
        afterItem: after(sidebarItemSchema),
        spaceId: Type.Optional(sidebarIdSchema),
    },
    { additionalProperties: false },
);
export type MoveSidebarFolderItemRequest = Static<typeof moveSidebarFolderItemRequestSchema>;

/** `POST /v0/sidebar/folders/:folderId/items/remove` */
export const removeSidebarFolderItemRequestSchema = Type.Object(
    { ...mutation, item: sidebarItemSchema, spaceId: Type.Optional(sidebarIdSchema) },
    { additionalProperties: false },
);
export type RemoveSidebarFolderItemRequest = Static<typeof removeSidebarFolderItemRequestSchema>;

/** `sidebar.updated`: read the sidebar again when `revision` is above the one held. */
export const sidebarUpdatedPayloadSchema = Type.Object({
    revision: Type.Integer(),
    mutationId: Type.Optional(mutationIdSchema),
});
export type SidebarUpdatedPayload = Static<typeof sidebarUpdatedPayloadSchema>;
