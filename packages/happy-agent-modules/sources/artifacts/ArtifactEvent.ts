import { Type, type Static } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";

import {
    artifactRecordSchema,
    artifactTimestampSchema,
    artifactVersionSchema,
} from "./Artifact.js";

const envelope = {
    eventId: Type.String({ minLength: 1, maxLength: 128 }),
    at: artifactTimestampSchema,
} as const;

export const artifactEventSchema = Type.Union([
    Type.Object(
        {
            ...envelope,
            type: Type.Literal("artifact_created"),
            artifact: artifactRecordSchema,
            version: artifactVersionSchema,
            /**
             * A new rich document's initial Markdown, for the content it starts with. Only
             * transactional listeners see it in time to store it with the artifact.
             */
            initialText: Type.Optional(Type.String()),
            /** The creation request's mutation ID, which that first content change records. */
            mutationId: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...envelope,
            type: Type.Literal("artifact_updated"),
            artifact: artifactRecordSchema,
            previousArtifact: artifactRecordSchema,
            version: artifactVersionSchema,
        },
        { additionalProperties: false },
    ),
    /** The artifact's own picture was set or removed; it makes no version. */
    Type.Object(
        {
            ...envelope,
            type: Type.Literal("artifact_image_updated"),
            artifact: artifactRecordSchema,
            previousArtifact: artifactRecordSchema,
        },
        { additionalProperties: false },
    ),
    /**
     * A todo list, document, or calendar an earlier daemon kept as a Surface became the artifact
     * of the same ID. Only modules that kept something about the Surface act on it; it is not
     * news to anyone, so the API announces nothing.
     */
    Type.Object(
        {
            ...envelope,
            type: Type.Literal("artifact_imported"),
            artifact: artifactRecordSchema,
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            ...envelope,
            type: Type.Literal("artifact_deleted"),
            artifact: artifactRecordSchema,
            previousArtifact: artifactRecordSchema,
        },
        { additionalProperties: false },
    ),
]);

export type ArtifactEvent = Static<typeof artifactEventSchema>;
export type ArtifactEventListener = (ctx: Context, event: ArtifactEvent) => Promise<void> | void;
export type ArtifactUnsubscribe = () => void;
