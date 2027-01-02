import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
    HappyAgentClient,
    createSidebarSplitRequestSchema,
    moveSidebarEntryRequestSchema,
    openSidebarEntryRequestSchema,
    sidebarChangeResponseSchema,
    sidebarItemSchema,
    sidebarUpdatedPayloadSchema,
    updateSidebarSplitRequestSchema,
    type HappyAgentEvent,
    type Sidebar,
} from "../sources/index.js";

const sidebar: Sidebar = {
    spaces: [
        {
            id: "home",
            name: "Home",
            orderKey: "5",
            widgets: [{ id: "list", kind: "list", orderKey: "5" }],
        },
    ],
    entries: [{ spaceId: "home", item: "folder:work", widgetId: null, orderKey: "5" }],
    hidden: [{ spaceId: "home", item: "task:done" }],
    splits: [],
    folders: [
        {
            id: "work",
            name: "Work",
            items: ["bot:writer"],
            createdBy: "standalone",
            revision: 1,
            shared: false,
            avatar: null,
        },
    ],
    links: [],
    revision: 3,
};

describe("sidebar protocol", () => {
    it("names only the items a daemon has", () => {
        for (const item of ["nav:activity", "bot:a1", "task:a1", "vault:a1", "split:a1"])
            expect(Value.Check(sidebarItemSchema, item)).toBe(true);
        for (const item of ["nav:memory", "channel:a1", "surface:a1", "bot:", "bot:A1", "bot:a 1"])
            expect(Value.Check(sidebarItemSchema, item)).toBe(false);
    });

    it("tells a place apart from none, and bounds a ratio", () => {
        const move = { spaceId: "home", item: "bot:a1" };
        expect(Value.Check(moveSidebarEntryRequestSchema, { ...move, widgetId: null })).toBe(true);
        expect(Value.Check(moveSidebarEntryRequestSchema, move)).toBe(false);
        expect(
            Value.Check(createSidebarSplitRequestSchema, { ...move, onto: "bot:b1", side: "left" }),
        ).toBe(false);
        expect(Value.Check(updateSidebarSplitRequestSchema, { ratio: 0.2 })).toBe(true);
        expect(Value.Check(updateSidebarSplitRequestSchema, { ratio: 0.9 })).toBe(false);
        // A visit takes whatever was opened.
        expect(Value.Check(openSidebarEntryRequestSchema, { item: "channel:any" })).toBe(true);
    });

    it("sends each change to its own route and reads the layout after it", async () => {
        const requests: [string, string, unknown][] = [];
        const client = new HappyAgentClient({
            endpoint: "http://agent.local",
            token: "t",
            fetch: async (input, init) => {
                const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
                requests.push([init?.method ?? "GET", new URL(input.toString()).pathname, body]);
                return Response.json({ ...sidebar, folderId: "work" });
            },
        });
        await client.moveSidebarEntry({ spaceId: "home", item: "bot:a1", widgetId: "list" });
        await client.deleteSidebarWidget("list");
        const made = await client.createSidebarFolder({ spaceId: "home", items: ["bot:a1"] });
        await client.moveSidebarFolderItem("work", { item: "bot:a1", afterItem: null });
        expect(Value.Check(sidebarChangeResponseSchema, made)).toBe(true);
        expect(requests).toEqual([
            [
                "POST",
                "/v0/sidebar/entries/move",
                { spaceId: "home", item: "bot:a1", widgetId: "list" },
            ],
            ["DELETE", "/v0/sidebar/widgets/list", {}],
            ["POST", "/v0/sidebar/folders", { spaceId: "home", items: ["bot:a1"] }],
            ["POST", "/v0/sidebar/folders/work/items/move", { item: "bot:a1", afterItem: null }],
        ]);
    });

    it("types the hint to read again", () => {
        const event: HappyAgentEvent = {
            cursor: "01991f3a-6d2f-7000-8000-3a0b2c4d5e6f",
            occurredAt: 1,
            type: "sidebar.updated",
            payload: { revision: 4, mutationId: "pin" },
        };
        expect(Value.Check(sidebarUpdatedPayloadSchema, event.payload)).toBe(true);
    });
});
