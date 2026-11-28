import { artifactUrlSchema } from "@slopus/happy-agent-client";
import { Value } from "@sinclair/typebox/value";

import {
    ArtifactInputError,
    isCollaborativeArtifactType,
    type ArtifactRecord,
    type CollaborativeArtifactType,
} from "../Artifact.js";

/** Parse without fetching. Only a normalized HTTP(S) address without credentials is published. */
export function normalizeArtifactUrl(url: string): string {
    let address: URL;
    try {
        address = new URL(url);
    } catch {
        throw new ArtifactInputError(`${JSON.stringify(url)} is not a URL.`);
    }
    if (address.protocol !== "http:" && address.protocol !== "https:") {
        throw new ArtifactInputError("Only http and https pages can be live artifacts.");
    }
    if (address.username !== "" || address.password !== "") {
        throw new ArtifactInputError("A live artifact cannot carry a user name or password.");
    }
    if (!Value.Check(artifactUrlSchema, address.href)) {
        throw new ArtifactInputError(
            "The live URL must be a valid address of at most 4,096 characters.",
        );
    }
    return address.href;
}

/** One fixed compatibility entry; metadata changes never need to write content. */
export const LIVE_ARTIFACT_FALLBACK =
    '<!doctype html>\n<html><head><meta charset="utf-8"><title>Live page</title></head><body><p>This is a live page. Open it in a newer Happy client.</p></body></html>\n';

/**
 * The one entry every todo list, rich document, and calendar holds, for clients that cannot open
 * them. It names no title, so renaming never writes content.
 */
export const COLLABORATIVE_ARTIFACT_FALLBACK =
    '<!doctype html>\n<html><head><meta charset="utf-8"><title>Happy</title></head><body><p>This is a todo list, document, or calendar. Open it in a newer Happy client.</p></body></html>\n';

/** The tools that change each collaborative type's content, for a refusal to name. */
const COLLABORATIVE_TOOLS: Readonly<Record<CollaborativeArtifactType, string>> = {
    todo: "a todo list. Change its todos with create_todo, update_todo, reorder_todo, and delete_todo",
    rich_document:
        "a rich document. Read it with read_document and change it with edit_document or update_document",
    calendar:
        "a calendar. Change its events with create_calendar_event, update_calendar_event, and delete_calendar_event",
};

export function requireFileArtifact(artifact: ArtifactRecord): void {
    if (isCollaborativeArtifactType(artifact.type)) {
        throw new ArtifactInputError(
            `This artifact is ${COLLABORATIVE_TOOLS[artifact.type]}; it has no files to edit.`,
        );
    }
    if (artifact.live !== undefined) {
        throw new ArtifactInputError(
            "This artifact's content is a live URL. Change its URL with update_artifact; its fallback files cannot be edited.",
        );
    }
}
