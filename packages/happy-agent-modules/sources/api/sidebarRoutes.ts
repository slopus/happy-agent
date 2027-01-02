import {
    createSidebarFolderRequestSchema,
    createSidebarSpaceRequestSchema,
    createSidebarSplitRequestSchema,
    createSidebarWidgetRequestSchema,
    moveSidebarEntryRequestSchema,
    moveSidebarFolderItemRequestSchema,
    moveSidebarWidgetRequestSchema,
    openSidebarEntryRequestSchema,
    removeSidebarEntryRequestSchema,
    removeSidebarFolderItemRequestSchema,
    renameSidebarFolderRequestSchema,
    sidebarMutationRequestSchema,
    updateSidebarSpaceRequestSchema,
    updateSidebarSplitRequestSchema,
} from "@slopus/happy-agent-client";
import { type Static, type TObject, Type } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";

import type { SidebarChange, SidebarErrorCode, SidebarModule } from "../sidebar/index.js";
import { mutationIdSchema } from "./ApiSchemas.js";

/** One way to change the sidebar: the body it takes, and what it does with one that matches. */
export interface SidebarRoute {
    readonly schema: TObject;
    /** A delete may come without a body. */
    readonly emptyBody: boolean;
    readonly run: (
        ctx: Context,
        sidebar: SidebarModule,
        id: string,
        body: unknown,
    ) => Promise<object>;
}

/** Each route's path under `/v0/sidebar/`, where `:id` stands for what it changes. */
const ROUTES: Readonly<Record<string, SidebarRoute>> = {
    "POST spaces": route(
        createSidebarSpaceRequestSchema,
        (_id, { name, afterSpaceId, mutationId }) => ({
            type: "createSpace",
            ...(name === undefined ? {} : { name }),
            ...(mutationId === undefined ? {} : { mutationId }),
            after: afterSpaceId,
        }),
        "spaceId",
    ),
    "PATCH spaces/:id": route(updateSidebarSpaceRequestSchema, (spaceId, body) => ({
        type: "updateSpace",
        spaceId,
        ...(body.name === undefined ? {} : { name: body.name }),
        after: body.afterSpaceId,
    })),
    "DELETE spaces/:id": route(sidebarMutationRequestSchema, (spaceId) => ({
        type: "deleteSpace",
        spaceId,
    })),
    "POST spaces/:id/widgets": route(
        createSidebarWidgetRequestSchema,
        (spaceId, { kind, afterWidgetId, mutationId }) => ({
            type: "createWidget",
            spaceId,
            kind,
            ...(mutationId === undefined ? {} : { mutationId }),
            after: afterWidgetId,
        }),
        "widgetId",
    ),
    "PATCH widgets/:id": route(moveSidebarWidgetRequestSchema, (widgetId, body) => ({
        type: "moveWidget",
        widgetId,
        after: body.afterWidgetId ?? null,
    })),
    "DELETE widgets/:id": route(sidebarMutationRequestSchema, (widgetId) => ({
        type: "deleteWidget",
        widgetId,
    })),
    "POST entries/move": route(
        moveSidebarEntryRequestSchema,
        (_id, { spaceId, item, widgetId, afterItem }) => ({
            type: "moveEntry",
            spaceId,
            item,
            widgetId,
            after: afterItem,
        }),
    ),
    "POST entries/remove": route(removeSidebarEntryRequestSchema, (_id, { spaceId, item }) => ({
        type: "removeEntry",
        spaceId,
        item,
    })),
    "POST splits": route(
        createSidebarSplitRequestSchema,
        (_id, { spaceId, item, onto, side, mutationId }) => ({
            type: "createSplit",
            spaceId,
            item,
            onto,
            side,
            ...(mutationId === undefined ? {} : { mutationId }),
        }),
        "splitId",
    ),
    "PATCH splits/:id": route(updateSidebarSplitRequestSchema, (splitId, { ratio, items }) => ({
        type: "updateSplit",
        splitId,
        ...(ratio === undefined ? {} : { ratio }),
        ...(items === undefined ? {} : { items }),
    })),
    "DELETE splits/:id": route(sidebarMutationRequestSchema, (splitId) => ({
        type: "separateSplit",
        splitId,
    })),
    "POST folders": route(
        createSidebarFolderRequestSchema,
        (_id, { spaceId, name, items, mutationId }) => ({
            type: "createFolder",
            spaceId,
            ...(name === undefined ? {} : { name }),
            items: items ?? [],
            ...(mutationId === undefined ? {} : { mutationId }),
        }),
        "folderId",
    ),
    "PATCH folders/:id": route(renameSidebarFolderRequestSchema, (folderId, { name }) => ({
        type: "renameFolder",
        folderId,
        name,
    })),
    "DELETE folders/:id": route(sidebarMutationRequestSchema, (folderId) => ({
        type: "deleteFolder",
        folderId,
    })),
    "POST folders/:id/items/move": route(
        moveSidebarFolderItemRequestSchema,
        (folderId, { item, afterItem, spaceId }) => ({
            type: "moveFolderItem",
            folderId,
            item,
            after: afterItem,
            ...(spaceId === undefined ? {} : { spaceId }),
        }),
    ),
    "POST folders/:id/items/remove": route(
        removeSidebarFolderItemRequestSchema,
        (folderId, { item, spaceId }) => ({
            type: "removeFolderItem",
            folderId,
            item,
            ...(spaceId === undefined ? {} : { spaceId }),
        }),
    ),
};

/** Opening an item in one space is a change like the others; without one it is a visit. */
const openRoute: SidebarRoute = {
    schema: bounded(openSidebarEntryRequestSchema),
    emptyBody: false,
    run: async (ctx, sidebar, _id, body) => {
        const { spaceId, item } = body as Static<typeof openSidebarEntryRequestSchema>;
        return spaceId === undefined
            ? await sidebar.visit(ctx, item)
            : (await sidebar.change(ctx, { type: "openEntry", spaceId, item })).sidebar;
    },
};

/** The sidebar change a request asks for, or undefined when there is no such route. */
export function sidebarRoute(
    method: string | undefined,
    path: string,
): { readonly route: SidebarRoute; readonly id: string } | undefined {
    const parts = path.split("/");
    const id = parts.length > 1 && parts[0] !== "entries" ? parts[1]! : "";
    if (id !== "") parts[1] = ":id";
    const key = `${method ?? ""} ${parts.join("/")}`;
    if (key === "POST entries/open") return { route: openRoute, id };
    return Object.hasOwn(ROUTES, key) ? { route: ROUTES[key]!, id } : undefined;
}

/** The status each refusal answers with. */
export function sidebarErrorStatus(code: SidebarErrorCode): 400 | 404 | 409 {
    if (code === "not_found") return 404;
    return code === "invalid_request" || code === "not_a_list" || code === "too_many_avatars"
        ? 400
        : 409;
}

function route<Schema extends TObject>(
    schema: Schema,
    change: (id: string, body: Static<Schema>) => SidebarChange,
    made?: "spaceId" | "widgetId" | "splitId" | "folderId",
): SidebarRoute {
    return {
        schema: bounded(schema),
        emptyBody: schema === (sidebarMutationRequestSchema as TObject),
        run: async (ctx, sidebar, id, body) => {
            const changed = await sidebar.change(ctx, change(id, body as Static<Schema>));
            return made === undefined
                ? changed.sidebar
                : { ...changed.sidebar, [made]: changed.madeId };
        },
    };
}

/** The client's schema, closed, with the daemon's bound on `mutationId` as on every other write. */
function bounded(schema: TObject): TObject {
    return Type.Object(
        { ...schema.properties, mutationId: Type.Optional(mutationIdSchema) },
        { additionalProperties: false },
    );
}
