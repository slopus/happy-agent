import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";

import {
    ArtifactConflictError,
    ArtifactInputError,
    type ArtifactAuthor,
    type ArtifactEvent,
} from "../../sources/artifacts/index.js";
import { artifactsWorld, type ArtifactsWorld } from "./support/artifactsWorld.js";

const PERSON: ArtifactAuthor = { kind: "user", userId: "userdana" };

const worlds: ArtifactsWorld[] = [];
afterEach(async () => {
    for (const world of worlds.splice(0)) await world.close();
});

async function world(name: string): Promise<ArtifactsWorld> {
    const created = await artifactsWorld(name);
    worlds.push(created);
    return created;
}

async function png(color: string): Promise<string> {
    const bytes = await sharp({
        create: { width: 4, height: 4, channels: 3, background: color },
    })
        .png()
        .toBuffer();
    return bytes.toString("base64");
}

describe("collaborative artifacts", () => {
    it("makes a todo list, document, or calendar with one inert version and no files of its own", async () => {
        const w = await world("collaborative-create");
        const seen: ArtifactEvent[] = [];
        w.artifacts.onEventTransactional((_ctx, event) => {
            seen.push(event);
        });
        const { artifact, created } = await w.artifacts.createCollaborative(w.ctx, {
            type: "rich_document",
            title: "Launch notes",
            text: "# Launch notes\n",
            author: PERSON,
        });
        expect(created).toBe(true);
        expect(artifact).toMatchObject({
            type: "rich_document",
            title: "Launch notes",
            latestVersion: 1,
            fileCount: 1,
            entry: { path: "index.html", mimeType: "text/html" },
            createdBy: PERSON,
        });
        expect(w.artifacts.isCollaborative(artifact)).toBe(true);
        // The listener that stores the content learns the initial text in the same transaction.
        expect(seen).toMatchObject([{ type: "artifact_created", initialText: "# Launch notes\n" }]);
        const list = await w.artifacts.createCollaborative(w.ctx, {
            type: "todo",
            title: "Groceries",
            author: PERSON,
        });
        const calendar = await w.artifacts.createCollaborative(w.ctx, {
            type: "calendar",
            title: "Team",
            author: PERSON,
        });
        // Every one of them holds the same stored notice, which names no title.
        expect(list.artifact.entry.sha256).toBe(artifact.entry.sha256);
        expect(calendar.artifact.entry.sha256).toBe(artifact.entry.sha256);
        const stored = await w.artifacts.readFile(w.ctx, list.artifact.id, "latest", "index.html", {
            maxBytes: 4096,
        });
        expect(new TextDecoder().decode(stored.bytes)).not.toContain("Groceries");

        const again = await w.artifacts.createCollaborative(w.ctx, {
            id: artifact.id,
            type: "rich_document",
            title: "Something else",
            author: PERSON,
        });
        expect(again).toEqual({ artifact, created: false });

        await expect(
            w.artifacts.createCollaborative(w.ctx, {
                type: "todo",
                title: "Text",
                text: "- a",
                author: PERSON,
            }),
        ).rejects.toThrow(ArtifactInputError);
        await expect(
            w.artifacts.create(w.ctx, {
                type: "calendar",
                title: "Files",
                files: [
                    {
                        path: "index.html",
                        uploadId: (await w.artifacts.stageText(w.ctx, "<p>x</p>")).id,
                    },
                ],
                author: PERSON,
            }),
        ).rejects.toThrow(ArtifactInputError);
    });

    it("renames through ordinary versions and refuses files and covers", async () => {
        const w = await world("collaborative-update");
        const { artifact } = await w.artifacts.createCollaborative(w.ctx, {
            type: "todo",
            title: "Groceries",
            author: PERSON,
        });
        const renamed = await w.artifacts.update(w.ctx, {
            artifactId: artifact.id,
            title: "Weekend groceries",
            author: PERSON,
        });
        expect(renamed).toMatchObject({ latestVersion: 2, title: "Weekend groceries" });
        expect(renamed.entry).toEqual(artifact.entry);
        // The same title again makes nothing.
        const same = await w.artifacts.update(w.ctx, {
            artifactId: artifact.id,
            title: "Weekend groceries",
            author: PERSON,
        });
        expect(same.latestVersion).toBe(2);
        for (const change of [
            { remove: ["index.html"] },
            { replaceAll: false },
            { cover: "a.png" },
        ])
            await expect(
                w.artifacts.update(w.ctx, { artifactId: artifact.id, ...change, author: PERSON }),
            ).rejects.toThrow(ArtifactInputError);
        await expect(
            w.artifacts.commitFileChanges(w.ctx, {
                agentId: "agentalpha",
                artifactId: artifact.id,
                operationId: "tool:write",
                writes: new Map([["index.html", new TextEncoder().encode("<p>hi</p>")]]),
                removes: [],
            }),
        ).rejects.toThrow(/create_todo/);
    });

    it("moves a Surface into the catalog once, telling only its import, keeping when it was made", async () => {
        const w = await world("collaborative-import");
        const events = w.events.length;
        const id = "s4k8m2q9w1e5r7y3u6i0o2p4";
        const imported = await w.artifacts.importCollaborative(w.ctx, {
            id,
            type: "calendar",
            title: "Team calendar",
            createdAt: 1_700_000_000_000,
            author: { kind: "user" },
            image: { data: "UklGRg==", etag: '"abc"', thumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI" },
        });
        expect(imported).toBe(true);
        expect(
            await w.artifacts.importCollaborative(w.ctx, {
                id,
                type: "calendar",
                title: "Again",
                createdAt: 1,
                author: { kind: "user" },
            }),
        ).toBe(false);
        // Only the one import is told, for the modules that kept something about the Surface.
        expect(w.events.slice(events)).toMatchObject([
            { type: "artifact_imported", artifact: { id, type: "calendar" } },
        ]);
        const artifact = await w.artifacts.get(w.ctx, id);
        expect(artifact).toMatchObject({
            title: "Team calendar",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            createdBy: { kind: "user" },
            image: { thumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI" },
        });
        expect(artifact?.source).toBeUndefined();
        expect(await w.artifacts.image(w.ctx, id)).toEqual({
            data: "UklGRg==",
            etag: '"abc"',
            thumbhash: "1QcSHQRnh493V4dIh4eXh1h4kJUI",
        });
    });

    it("sets and removes an artifact's picture without making a version", async () => {
        const w = await world("artifact-images");
        const { artifact } = await w.artifacts.createCollaborative(w.ctx, {
            type: "todo",
            title: "Groceries",
            image: { data: await png("#ff0000") },
            author: PERSON,
        });
        expect(artifact.image?.thumbhash).toEqual(expect.any(String));
        const red = await w.artifacts.image(w.ctx, artifact.id);
        expect(await sharp(Buffer.from(red!.data, "base64")).metadata()).toMatchObject({
            format: "webp",
        });

        const same = await w.artifacts.changeImage(w.ctx, {
            artifactId: artifact.id,
            image: { data: await png("#ff0000") },
        });
        expect(same.revision).toBe(artifact.revision);

        const before = w.events.length;
        const blue = await w.artifacts.changeImage(w.ctx, {
            artifactId: artifact.id,
            expectedRevision: artifact.revision,
            image: { data: await png("#0000ff") },
        });
        expect(blue).toMatchObject({
            latestVersion: 1,
            updatedAt: artifact.updatedAt,
            updatedBy: artifact.updatedBy,
            revision: artifact.revision + 1,
        });
        expect(blue.image).not.toEqual(artifact.image);
        await expect(
            w.artifacts.changeImage(w.ctx, {
                artifactId: artifact.id,
                expectedRevision: artifact.revision,
                image: null,
            }),
        ).rejects.toThrow(ArtifactConflictError);
        const cleared = await w.artifacts.changeImage(w.ctx, {
            artifactId: artifact.id,
            image: null,
        });
        expect(cleared.image).toBeUndefined();
        expect(await w.artifacts.image(w.ctx, artifact.id)).toBeUndefined();
        const removedAgain = await w.artifacts.changeImage(w.ctx, {
            artifactId: artifact.id,
            image: null,
        });
        expect(removedAgain.revision).toBe(cleared.revision);
        await new Promise((resolve) => setImmediate(resolve));
        expect(w.events.slice(before).map((event) => event.type)).toEqual([
            "artifact_image_updated",
            "artifact_image_updated",
        ]);
        await expect(
            w.artifacts.changeImage(w.ctx, {
                artifactId: artifact.id,
                image: { data: "bm9wZQ==" },
            }),
        ).rejects.toThrow(ArtifactInputError);
    });
});
