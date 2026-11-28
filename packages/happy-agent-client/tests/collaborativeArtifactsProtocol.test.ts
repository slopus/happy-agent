import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import {
    HappyAgentClient,
    artifactSchema,
    artifactTypeSchema,
    calendarEventSchema,
    calendarEventUpdatedPayloadSchema,
    createArtifactRequestSchema,
    healthResponseSchema,
    searchResultSchema,
    surfaceDocumentPresenceFrameSchema,
    surfaceDocumentSchema,
    surfaceDocumentUpdateFrameSchema,
    todoSchema,
    todoUpdatedPayloadSchema,
    type Artifact,
} from "../sources/index.js";

const id = "s4k8m2q9w1e5r7y3u6i0o2p4";
const version = "01991f3a-5c1e-7000-8000-2f9a1b3c4d5e";
const now = 1_755_400_000_000;
const author = { kind: "user", userId: null } as const;
const fallback = {
    path: "index.html",
    mimeType: "text/html",
    size: 412,
    sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
};
const artifact: Artifact = {
    id,
    type: "rich_document",
    title: "Launch notes",
    status: "active",
    latestVersion: 1,
    latestMajor: 1,
    latestMinor: 0,
    entry: fallback,
    fileCount: 1,
    size: 412,
    background: null,
    display: null,
    cover: null,
    summary: null,
    live: null,
    promptDocument: { description: "Read before planning a launch." },
    source: null,
    createdBy: author,
    createdAt: now,
    updatedBy: author,
    updatedSource: null,
    updatedAt: now,
    deletedBy: null,
    deletedSource: null,
    deletedAt: null,
    version,
};

function recordingClient() {
    const requests: { method: string; url: string; body: unknown }[] = [];
    const client = new HappyAgentClient({
        endpoint: "http://agent.local",
        token: "t",
        fetch: async (input, init) => {
            requests.push({
                method: init?.method ?? "GET",
                url: input.toString(),
                body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
            });
            return Response.json({});
        },
    });
    return { client, requests };
}

describe("collaborative artifacts protocol", () => {
    it("adds the three types beside the file types, with promptDocument on rich documents", () => {
        for (const type of ["todo", "rich_document", "calendar", "document", "markdown"])
            expect(Value.Check(artifactTypeSchema, type)).toBe(true);
        expect(Value.Check(artifactSchema, artifact)).toBe(true);
        const { promptDocument: _promptDocument, ...older } = artifact;
        expect(Value.Check(artifactSchema, { ...older, type: "todo" })).toBe(true);
        expect(Value.Check(artifactSchema, { ...artifact, promptDocument: null })).toBe(true);
        expect(
            Value.Check(artifactSchema, { ...artifact, promptDocument: { description: " " } }),
        ).toBe(false);
    });

    it("creates collaborative artifacts without files and file artifacts with them", () => {
        const valid = (body: unknown): boolean => Value.Check(createArtifactRequestSchema, body);
        expect(valid({ type: "todo", title: "Shopping" })).toBe(true);
        expect(valid({ type: "calendar", title: "Team", id, mutationId: "m" })).toBe(true);
        expect(valid({ type: "rich_document", title: "Notes", text: "# Notes\n" })).toBe(true);
        expect(valid({ type: "rich_document", title: "Notes", text: "a\u0000b" })).toBe(false);
        expect(
            valid({ type: "todo", title: "Shopping", files: [{ path: "index.md", text: "x" }] }),
        ).toBe(false);
        expect(valid({ type: "markdown", title: "Report" })).toBe(false);
        expect(
            valid({ type: "markdown", title: "Report", files: [{ path: "index.md", text: "x" }] }),
        ).toBe(true);
    });

    it("names the artifact beside the deprecated surfaceId in content, events, and frames", () => {
        const todo = {
            id: "t4k8m2q9w1e5r7y3u6i0o2p4",
            artifactId: id,
            surfaceId: id,
            authorUserId: null,
            text: "Pick up groceries",
            status: "active",
            orderKey: "5",
            createdAt: now,
            updatedAt: now,
            completedAt: null,
            deletedAt: null,
            version,
        };
        expect(Value.Check(todoSchema, todo)).toBe(true);
        const { artifactId: _artifactId, ...olderTodo } = todo;
        expect(Value.Check(todoSchema, olderTodo)).toBe(true);
        expect(
            Value.Check(todoUpdatedPayloadSchema, {
                artifactId: id,
                surfaceId: id,
                todoId: todo.id,
                previousVersion: version,
                version,
                changes: { updatedAt: now },
            }),
        ).toBe(true);
        expect(
            Value.Check(calendarEventSchema, {
                id: "e4k8m2q9w1e5r7y3u6i0o2p4",
                artifactId: id,
                surfaceId: id,
                authorUserId: null,
                title: "",
                notes: null,
                location: null,
                timing: { kind: "allDay", startDate: "2026-10-20", endDate: "2026-10-21" },
                recurrence: null,
                status: "active",
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
                version,
            }),
        ).toBe(true);
        expect(
            Value.Check(calendarEventUpdatedPayloadSchema, {
                artifactId: id,
                surfaceId: id,
                eventId: "e4k8m2q9w1e5r7y3u6i0o2p4",
                previousVersion: version,
                version,
                changes: { updatedAt: now },
            }),
        ).toBe(true);
        expect(
            Value.Check(surfaceDocumentSchema, {
                artifactId: id,
                surfaceId: id,
                text: "",
                authorUserId: null,
                lastEditorUserId: null,
                createdAt: now,
                updatedAt: now,
                version,
                seq: 0,
            }),
        ).toBe(true);
        expect(
            Value.Check(surfaceDocumentUpdateFrameSchema, {
                artifactId: id,
                surfaceId: id,
                seq: 1,
                update: "AQ==",
                mutationId: null,
                actor: { userId: null, agentId: null },
                source: "api",
            }),
        ).toBe(true);
        expect(
            Value.Check(surfaceDocumentPresenceFrameSchema, {
                artifactId: id,
                surfaceId: id,
                clientKey: "k",
                revision: 1,
                active: false,
            }),
        ).toBe(true);
        expect(
            Value.Check(searchResultSchema, {
                type: "todo",
                key: "todo:t1",
                rank: 1,
                artifactId: id,
                surfaceId: id,
                todoId: "t1",
                text: "Book the venue",
                status: "active",
            }),
        ).toBe(true);
        expect(
            Value.Check(healthResponseSchema, {
                healthy: true,
                ready: true,
                status: "ready",
                version: { protocol: 35, daemon: "1.0.0" },
                capabilities: { collaborativeArtifacts: true },
            }),
        ).toBe(true);
    });

    it("addresses todos, documents, and calendars under the artifact", async () => {
        const { client, requests } = recordingClient();
        const artifactId = "art/1";
        const base = "http://agent.local/v0/artifacts/art%2F1";
        await client.createArtifact({ type: "todo", title: "Shopping" });
        await client.listArtifactTodos(artifactId, { scope: "all" });
        await client.createArtifactTodo(artifactId, { text: "Milk" });
        await client.getArtifactTodo(artifactId, "t1");
        await client.updateArtifactTodo(
            artifactId,
            "t1",
            { status: "completed" },
            { ifMatch: version },
        );
        await client.reorderArtifactTodo(artifactId, "t1", { afterId: null }, { ifMatch: version });
        await client.deleteArtifactTodo(artifactId, "t1", { ifMatch: version });
        await client.listArtifactTodoVersions(artifactId, "t1", { limit: 2 });
        await client.getArtifactTodoVersion(artifactId, "t1", version);
        await client.getArtifactDocument(artifactId, { seq: 3 });
        await client.getArtifactDocumentState(artifactId, { stateVector: "AA==" });
        await client.sendArtifactDocumentUpdate(artifactId, { mutationId: "m1", update: "AQ==" });
        await client.listArtifactDocumentUpdates(artifactId, { afterSeq: 40 });
        await client.subscribeArtifactDocument(artifactId, { streamId: "s1" });
        await client.unsubscribeArtifactDocument(artifactId, { streamId: "s1" });
        await client.sendArtifactDocumentPresence(artifactId, {
            streamId: "s1",
            awarenessClientId: 7,
            update: "AQ==",
        });
        await client.listArtifactDocumentVersions(artifactId);
        await client.getArtifactDocumentVersion(artifactId, version);
        await client.listArtifactCalendarEvents(artifactId, {
            from: 0,
            to: 86_400_000,
            timeZone: "UTC",
        });
        await client.getArtifactCalendarEvent(artifactId, "e1");
        await client.deleteArtifactCalendarEvent(artifactId, "e1", { ifMatch: version });
        await client.listArtifactCalendarEventVersions(artifactId, "e1");
        await client.getArtifactCalendarEventVersion(artifactId, "e1", version);
        expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            "POST http://agent.local/v0/artifacts",
            `GET ${base}/todos?scope=all`,
            `POST ${base}/todos`,
            `GET ${base}/todos/t1`,
            `PATCH ${base}/todos/t1`,
            `POST ${base}/todos/t1/reorder`,
            `DELETE ${base}/todos/t1`,
            `GET ${base}/todos/t1/versions?limit=2`,
            `GET ${base}/todos/t1/versions/${version}`,
            `GET ${base}/document?seq=3`,
            `GET ${base}/document/state?stateVector=AA%3D%3D`,
            `POST ${base}/document/updates`,
            `GET ${base}/document/updates?afterSeq=40`,
            `POST ${base}/document/subscribe`,
            `POST ${base}/document/unsubscribe`,
            `POST ${base}/document/presence`,
            `GET ${base}/document/versions`,
            `GET ${base}/document/versions/${version}`,
            `GET ${base}/calendar?from=0&to=86400000&timeZone=UTC`,
            `GET ${base}/calendar/e1`,
            `DELETE ${base}/calendar/e1`,
            `GET ${base}/calendar/e1/versions`,
            `GET ${base}/calendar/e1/versions/${version}`,
        ]);
        expect(requests[0]?.body).toEqual({ type: "todo", title: "Shopping" });
    });

    it("gives any artifact a picture of its own, set and removed without a version", async () => {
        expect(Value.Check(artifactSchema, { ...artifact, image: { thumbhash: "1QcSHQ" } })).toBe(
            true,
        );
        expect(Value.Check(artifactSchema, { ...artifact, image: null })).toBe(true);
        expect(
            Value.Check(createArtifactRequestSchema, {
                type: "calendar",
                title: "Team",
                image: { data: "iVBORw0KGgo=" },
            }),
        ).toBe(true);
        expect(
            Value.Check(createArtifactRequestSchema, {
                type: "image",
                title: "Chart",
                files: [{ path: "chart.png", uploadId: "u1" }],
                image: { data: "iVBORw0KGgo=" },
            }),
        ).toBe(true);
        const { client, requests } = recordingClient();
        await client.setArtifactImage(
            id,
            { data: "iVBORw0KGgo=", mutationId: "m" },
            { ifMatch: version },
        );
        await client.removeArtifactImage(id, { ifMatch: version });
        expect(requests).toEqual([
            {
                method: "PUT",
                url: `http://agent.local/v0/artifacts/${id}/image`,
                body: { data: "iVBORw0KGgo=", mutationId: "m" },
            },
            { method: "DELETE", url: `http://agent.local/v0/artifacts/${id}/image`, body: {} },
        ]);
    });
});
