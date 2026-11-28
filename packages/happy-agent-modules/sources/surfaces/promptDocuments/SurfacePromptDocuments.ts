import { formatHappyReferenceUrl, type SurfacePromptDocument } from "@slopus/happy-agent-client";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";

import { SurfaceError } from "../SurfaceError.js";
import {
    MAX_PROMPT_DOCUMENTS,
    markPromptDocumentInputSchema,
    type MarkPromptDocumentInput,
    type PromptDocument,
    type PromptDocumentChange,
} from "./PromptDocument.js";
import {
    deletePromptDocument,
    readPromptDocument,
    readPromptDocuments,
    writePromptDocument,
} from "./PromptDocumentsStore.js";

/** An active rich document's live title, or undefined when the ID names none. */
type ReadDocument = (ctx: Context, artifactId: string) => Promise<{ title: string } | undefined>;

/**
 * The installation's important documents: one list of rich documents every agent is told to
 * read before acting. Every operation runs in its caller's transaction; the module checks who
 * may change the list before calling here.
 */
export class SurfacePromptDocuments {
    constructor(readonly document: ReadDocument) {}

    /** How a rich document reports its place in the list: null when it is not marked. */
    async entry(ctx: Context, artifactId: string): Promise<SurfacePromptDocument | null> {
        const record = await readPromptDocument(ctx, artifactId);
        if (record === undefined) return null;
        return {
            description: record.description,
            ...(record.name === null ? {} : { name: record.name }),
        };
    }

    /**
     * Every marked document, oldest mark first. `readable` is false for a document that is
     * missing, deleted, or not a rich document, which agents are not shown.
     */
    async list(ctx: Context): Promise<PromptDocument[]> {
        const documents: PromptDocument[] = [];
        for (const record of await readPromptDocuments(ctx)) {
            const document = await this.document(ctx, record.artifactId);
            documents.push({
                ...record,
                displayName: record.name ?? document?.title ?? "Unavailable document",
                link: formatHappyReferenceUrl({ kind: "artifact", id: record.artifactId }),
                readable: document !== undefined,
            });
        }
        return documents;
    }

    /**
     * Mark a document, or replace the name and description of one already marked. Re-marking
     * keeps its first mark, so its place in the list does not move; the same name and
     * description again changes nothing.
     */
    async mark(
        ctx: Context,
        actingAgentId: string,
        input: MarkPromptDocumentInput,
    ): Promise<PromptDocumentChange> {
        if (!Value.Check(markPromptDocumentInputSchema, input))
            throw new SurfaceError("invalid_request", "The important document is invalid.");
        if ((await this.document(ctx, input.artifactId)) === undefined)
            throw new SurfaceError(
                "not_found",
                "No rich document has that artifact ID. Only an existing rich_document artifact can be an important document.",
            );
        const current = await readPromptDocuments(ctx);
        const existing = current.find((record) => record.artifactId === input.artifactId);
        const name = input.name ?? null;
        const changed =
            existing === undefined ||
            existing.name !== name ||
            existing.description !== input.description;
        if (changed) {
            if (existing === undefined && current.length >= MAX_PROMPT_DOCUMENTS)
                throw new SurfaceError(
                    "conflict",
                    `This installation already has ${String(MAX_PROMPT_DOCUMENTS)} important documents. Unmark one first.`,
                );
            const now = Date.now();
            await writePromptDocument(ctx, {
                artifactId: input.artifactId,
                name,
                description: input.description,
                markedAt: existing?.markedAt ?? now,
                markedByAgentId: existing?.markedByAgentId ?? actingAgentId,
                updatedAt: now,
            });
        }
        return { artifactId: input.artifactId, changed, documents: await this.list(ctx) };
    }

    /** Remove a document from the list; one that is not marked changes nothing. */
    async unmark(ctx: Context, artifactId: string): Promise<PromptDocumentChange> {
        const changed = await deletePromptDocument(ctx, artifactId);
        return { artifactId, changed, documents: await this.list(ctx) };
    }
}
