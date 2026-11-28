import { Type } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";

import type { ComputeModule } from "../../compute/index.js";
import { MAX_MANAGED_IMAGE_BYTES } from "../../impl/images/normalizeManagedImage.js";
import { ArtifactInputError } from "../Artifact.js";

/** An absolute path on the agent's machine to the PNG, JPEG, or WebP that becomes a picture. */
export const artifactImagePathSchema = Type.String({
    minLength: 1,
    maxLength: 4096,
    pattern: "^(?:/|[A-Za-z]:[\\\\/]|\\\\\\\\)[^\\u0000]*$",
    description:
        "An absolute path to a PNG, JPEG, or WebP of at most 8 MiB that becomes the artifact's picture, the small image shown beside its title in lists, links, and the sidebar. It is not a cover and makes no version.",
});

/**
 * Read a picture from the agent's machine under the call's own permissions, bounded before it is
 * read, as base64 for the artifact's normalization.
 */
export async function readArtifactImagePath(
    ctx: Context,
    computeModule: ComputeModule,
    agentId: string,
    path: string,
): Promise<string> {
    const compute = await computeModule.resolve(ctx, agentId);
    if (compute === undefined) {
        throw new ArtifactInputError(
            "Your machine's files are unavailable, so no picture can be read.",
        );
    }
    const permissions = computeModule.permissionsForContext(ctx);
    const facts = await compute.fs.stat(permissions, path);
    if (!facts.isFile || facts.size > MAX_MANAGED_IMAGE_BYTES) {
        throw new ArtifactInputError(
            "The artifact's picture must be a PNG, JPEG, or WebP file of at most 8 MiB.",
        );
    }
    return Buffer.from(
        await compute.fs.readFileBuffer(permissions, path, { maxBytes: MAX_MANAGED_IMAGE_BYTES }),
    ).toString("base64");
}
