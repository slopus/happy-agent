import { createId } from "@paralleldrive/cuid2";
import type { Context } from "@steve.kite/stdlib";

import type {
    ArtifactEvent,
    ArtifactListQuery,
    ArtifactPage,
    ArtifactRecord,
    ArtifactsModule,
} from "../../../sources/artifacts/index.js";

type TransactionalListener = (ctx: Context, event: ArtifactEvent) => unknown;

/**
 * The artifacts catalog as the Surfaces module asks it: lookups, typed pages, and the creation
 * event it reacts to in the same transaction. The artifacts module is tested on its own.
 */
export class FakeArtifacts {
    readonly records = new Map<string, ArtifactRecord>();
    readonly #listeners: TransactionalListener[] = [];

    onEventTransactional(listener: TransactionalListener): void {
        this.#listeners.push(listener);
    }

    async get(_ctx: Context, id: string): Promise<ArtifactRecord | undefined> {
        return this.records.get(id);
    }

    async list(_ctx: Context, query: ArtifactListQuery = {}): Promise<ArtifactPage> {
        const matching = [...this.records.values()]
            .filter(
                (artifact) =>
                    (query.type === undefined || artifact.type === query.type) &&
                    (query.includeDeleted === true || artifact.status === "active") &&
                    (query.after === undefined || artifact.id > query.after),
            )
            .sort((a, b) => (a.id < b.id ? -1 : 1));
        const limit = query.limit ?? 50;
        const artifacts = matching.slice(0, limit);
        return matching.length > limit
            ? { artifacts, nextAfter: artifacts.at(-1)!.id }
            : { artifacts };
    }

    /** Make a todo list, rich document, or calendar as `createCollaborative` would. */
    async create(
        ctx: Context,
        type: "todo" | "rich_document" | "calendar",
        title: string,
        options: { id?: string; userId?: string | null; text?: string; createdAt?: number } = {},
    ): Promise<ArtifactRecord> {
        const at = options.createdAt ?? Date.now();
        const author = { kind: "user", userId: options.userId ?? undefined } as const;
        const artifact = {
            id: options.id ?? createId(),
            type,
            title,
            status: "active",
            latestVersion: 1,
            latestMajor: 1,
            latestMinor: 0,
            entry: { path: "index.html", mimeType: "text/html", size: 1, sha256: "0".repeat(64) },
            fileCount: 1,
            size: 1,
            createdBy: author,
            createdAt: at,
            updatedBy: author,
            updatedAt: at,
            revision: 1,
        } as ArtifactRecord;
        await ctx.inTx(async (tx) => {
            this.records.set(artifact.id, artifact);
            for (const listener of this.#listeners)
                await listener(tx, {
                    type: "artifact_created",
                    artifact,
                    ...(options.text === undefined ? {} : { initialText: options.text }),
                } as ArtifactEvent);
        });
        return artifact;
    }

    rename(id: string, title: string): void {
        this.records.set(id, { ...this.records.get(id)!, title });
    }

    remove(id: string): void {
        this.records.set(id, { ...this.records.get(id)!, status: "deleted" });
    }

    asModule(): ArtifactsModule {
        return this as unknown as ArtifactsModule;
    }
}
