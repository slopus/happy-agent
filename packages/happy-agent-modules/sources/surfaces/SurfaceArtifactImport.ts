import type { AgentKV } from "@slopus/happy-agent-base";
import { userIdSchema } from "@slopus/happy-agent-client";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";

import {
    artifactImageAssetSchema,
    artifactTimestampSchema,
    artifactTitleSchema,
    type ArtifactsModule,
} from "../artifacts/index.js";
import type { DurableFunctionsModule } from "../durableFunctions/index.js";
import { queryContentSurfacesAfter } from "./persistence/queryContentSurfacesAfter.js";

const IMPORT = "surfaces.artifacts.import";
/** Where the import has reached: the last Surface ID it handled, or done. */
const STATE = "artifact-import";
/** How many Surfaces one import transaction handles. */
const BATCH = 50;

const importStateSchema = Type.Union([
    Type.Object({ after: Type.String() }),
    Type.Object({ done: Type.Literal(true) }),
]);

/** The parts of a stored todo, document, or calendar head the import reads. */
const contentSurfaceSchema = Type.Object({
    type: Type.Union([Type.Literal("todo"), Type.Literal("document"), Type.Literal("calendar")]),
    name: artifactTitleSchema,
    creatorUserId: Type.Optional(Type.Unknown()),
    members: Type.Optional(Type.Array(Type.Object({ joinedAt: Type.Unknown() }))),
    updatedAt: Type.Unknown(),
});

/**
 * Makes every todo list, document, and calendar an earlier daemon kept as a Surface an artifact
 * with the same ID, so its content, kept where it is, becomes reachable again. It copies and
 * never rewrites or deletes the Surface, its picture, members, or chat. A durable job does it
 * in bounded transactions after start and remembers where it reached.
 */
export class SurfaceArtifactImport {
    #kv: AgentKV | undefined;

    constructor(
        readonly durable: DurableFunctionsModule,
        readonly artifacts: ArtifactsModule,
    ) {
        durable.register({
            name: IMPORT,
            argumentsSchema: Type.Null(),
            resultSchema: Type.Null(),
            executor: async (ctx) => {
                await this.#import(ctx);
                return null;
            },
        });
    }

    start(kv: AgentKV): void {
        this.#kv = kv;
    }

    async afterStart(ctx: Context): Promise<void> {
        await ctx.inTx(async (tx) => {
            if ("done" in (await this.#state(tx))) return;
            await this.durable.invoke(tx, {
                function: IMPORT,
                arguments: null,
                operationId: IMPORT,
                lockKeys: [IMPORT],
            });
        });
    }

    async #import(ctx: Context): Promise<void> {
        const kv = this.#kvOf();
        for (;;) {
            ctx.lifetime?.throwIfAborted();
            const more = await ctx.inTx(async (tx) => {
                const state = await this.#state(tx);
                if ("done" in state) return false;
                const rows = await queryContentSurfacesAfter(tx, state.after, BATCH);
                for (const row of rows) await this.#importOne(tx, row.id, row.value);
                const next = rows.length < BATCH ? { done: true } : { after: rows.at(-1)!.id };
                await kv.write(tx, STATE, next);
                return rows.length === BATCH;
            });
            if (!more) return;
        }
    }

    /** A head the artifact catalog could not hold is left out rather than stopping the import. */
    async #importOne(ctx: Context, id: string, value: unknown): Promise<void> {
        if (!Value.Check(contentSurfaceSchema, value)) return;
        const image = await this.#kvOf().read(ctx, `image.${id}`);
        const times = [value.updatedAt, ...(value.members ?? []).map((member) => member.joinedAt)];
        const createdAt = Math.min(
            ...times.filter((time): time is number => Value.Check(artifactTimestampSchema, time)),
        );
        await this.artifacts.importCollaborative(ctx, {
            id,
            type: value.type === "document" ? "rich_document" : value.type,
            title: value.name,
            createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
            author: Value.Check(userIdSchema, value.creatorUserId)
                ? { kind: "user", userId: value.creatorUserId }
                : { kind: "user" },
            ...(Value.Check(artifactImageAssetSchema, image) ? { image } : {}),
        });
    }

    async #state(ctx: Context) {
        const stored = await this.#kvOf().read(ctx, STATE);
        return Value.Check(importStateSchema, stored) ? stored : { after: "" };
    }

    #kvOf(): AgentKV {
        if (this.#kv === undefined) throw new Error("The Surface artifact import has not started.");
        return this.#kv;
    }
}
