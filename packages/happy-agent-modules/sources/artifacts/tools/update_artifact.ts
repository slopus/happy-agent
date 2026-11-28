import { agentPermissionMode, cuid2Schema, defineAgentTool } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";

import type { ComputeModule } from "../../compute/index.js";
import {
    ArtifactInputError,
    artifactPathSchema,
    artifactTitleSchema,
    MAX_ARTIFACT_FILES,
    type ArtifactRecord,
} from "../Artifact.js";
import type { ArtifactsModule } from "../ArtifactsModule.js";
import {
    describeArtifactWrite,
    requireWritableArtifact,
    shouldReviewArtifactWrite,
} from "../impl/artifactWriteAccess.js";
import {
    formatArtifactBackground,
    formatArtifactCover,
    formatArtifactLink,
    formatArtifactVersion,
    formatFileCount,
} from "../impl/formatArtifact.js";
import { modelArtifactFileCount } from "../impl/genUiEntry.js";
import { normalizeArtifactUrl, requireFileArtifact } from "../impl/liveArtifact.js";
import { artifactImagePathSchema, readArtifactImagePath } from "../impl/readArtifactImagePath.js";
import { quoteVisibleExact } from "../../impl/quoteVisibleExact.js";
import {
    describeArtifactSources,
    shouldReviewArtifactSources,
    stageArtifactSources,
} from "../impl/stageArtifactSources.js";
import {
    ARTIFACT_COVER_GUIDANCE,
    ARTIFACT_PRESENTED_NOTICE,
    ARTIFACT_TOOL_CAPABILITY,
    artifactToolBackgroundChangeSchema,
    artifactToolCoverChangeSchema,
    artifactToolDisplayChangeSchema,
    artifactToolResultSchema,
    artifactToolSourcesSchema,
    artifactToolSummaryChangeSchema,
    presentedArtifact,
} from "./common.js";

const updateArtifactToolInputSchema = Type.Object(
    {
        artifactId: cuid2Schema,
        title: Type.Optional(artifactTitleSchema),
        url: Type.Optional(
            Type.String({
                minLength: 1,
                maxLength: 4096,
                description:
                    "Replace a live artifact's http or https URL, keeping its original network. Not available for file artifacts.",
            }),
        ),
        background: Type.Optional(artifactToolBackgroundChangeSchema),
        display: Type.Optional(artifactToolDisplayChangeSchema),
        cover: Type.Optional(artifactToolCoverChangeSchema),
        summary: Type.Optional(artifactToolSummaryChangeSchema),
        files: Type.Optional(artifactToolSourcesSchema),
        remove: Type.Optional(
            Type.Array(artifactPathSchema, {
                maxItems: MAX_ARTIFACT_FILES,
                description: "Paths of files to take out of the artifact",
            }),
        ),
        major: Type.Optional(
            Type.Integer({
                minimum: 2,
                maximum: Number.MAX_SAFE_INTEGER,
                description:
                    "Make this version the next major version: exactly one more than the latest version's major, allowed once something changed since the last major version",
            }),
        ),
        imagePath: Type.Optional(
            Type.Union([artifactImagePathSchema, Type.Null()], {
                description:
                    "An absolute path to a PNG, JPEG, or WebP of at most 8 MiB that becomes the artifact's picture, the small image shown beside its title in lists, links, and the sidebar, or null to remove it. A picture is not a cover and makes no version.",
            }),
        ),
    },
    { additionalProperties: false },
);
type UpdateArtifactToolInput = Static<typeof updateArtifactToolInputSchema>;

/**
 * Change an artifact's title, background, and display, copy files in from the agent's machine,
 * remove files, or mark a major version, in one new version recorded as made by this agent where
 * it works.
 */
export function updateArtifactTool(
    artifacts: ArtifactsModule,
    compute: ComputeModule,
    agentId: string,
) {
    const reviewed = new WeakMap<UpdateArtifactToolInput, ArtifactRecord>();
    return defineAgentTool({
        name: "update_artifact",
        defer: true,
        capabilities: [ARTIFACT_TOOL_CAPABILITY],
        searchKeywords: [
            "rename artifact",
            "artifact title",
            "artifact display",
            "live url",
            "artifact background",
            "artifact cover",
            "feed image",
            "artifact summary",
            "major version",
            "add image to artifact",
            "remove artifact file",
            "artifact picture",
            "artifact icon",
        ],
        description: [
            "Change an artifact in one new version that keeps every earlier one, recorded as made by you, where you are working. title renames it, background changes the colour behind it, which almost every artifact leaves unset, display changes how the chat first shows it, and cover and summary change how it appears in the Feed.",
            'files copies files from your machine in, adding each path or replacing the file there — for example { "fromPath": "out/chart.png", "path": "images/chart.png" } to place an image you generated, or the files of an app you built and tried with the shell. A copy keeps its own name unless you give it a path. remove takes paths out. Write and edit text files with write_artifact_file and edit_artifact_file instead.',
            `${ARTIFACT_COVER_GUIDANCE} To add or replace one, copy the image in and name it in the same call: files: [{ "fromPath": "out/cover.webp", "path": "cover.webp" }], cover: "cover.webp". A later version keeps the cover and summary until a change names new ones or removes them with null; removing or replacing the cover's file without naming another cover fails.`,
            "Every change makes a minor version, such as 1.3 after 1.2. When the artifact reaches a meaningful milestone, mark it with major, exactly one more than the latest major version: 2 makes this version 2.0, alone or together with the other changes. A major version needs at least one change since the last one.",
            "For a live-URL artifact, url replaces its address while keeping the network captured at creation. Every update is reviewed in Auto. Do not supply files or remove: the fallback entry is generated, not editable. File artifacts and live artifacts cannot be converted into one another.",
            "A todo list, rich document, or calendar has no files: rename it or change its summary here, and change its content with its own tools.",
            "imagePath sets the artifact's picture, the small image beside its title in lists, links, and the sidebar, and null removes it. A call that only changes the picture makes no version.",
        ].join("\n\n"),
        parameters: updateArtifactToolInputSchema,
        returnType: artifactToolResultSchema,
        durable: true,
        shouldReviewInAutoMode: async (input, ctx) => {
            const current = await artifacts.get(ctx, input.artifactId);
            if (current !== undefined) reviewed.set(input, current);
            return (
                input.url !== undefined ||
                current?.live !== undefined ||
                (await shouldReviewArtifactWrite(ctx, artifacts, agentId, input.artifactId)) ||
                (await shouldReviewArtifactSources(ctx, compute, agentId, localReads(input)))
            );
        },
        // Only reading files outside the workspace needs the machine; the catalog never does.
        shouldRunInFullAccessInAutoMode: async (input, ctx) =>
            input.url === undefined &&
            (await artifacts.get(ctx, input.artifactId))?.live === undefined &&
            (await shouldReviewArtifactSources(ctx, compute, agentId, localReads(input))),
        describeAutoPermissionAction: (input) => {
            const { artifactId, files, url, title } = input;
            const current = reviewed.get(input);
            if (current?.live !== undefined) {
                const effectiveUrl =
                    url === undefined ? current.live.url : normalizeArtifactUrl(url);
                return `updating live artifact ${quoteVisibleExact(artifactId)} to ${quoteVisibleExact(effectiveUrl)}, titled ${quoteVisibleExact(title ?? current.title)}. The user's client loads it through recorded network ${quoteVisibleExact(current.live.networkId)}, running the page's scripts in an isolated artifact browser profile. ${artifacts.describeLiveNetwork(effectiveUrl)} No Full access is granted`;
            }
            if (input.imagePath != null && (files === undefined || files.length === 0))
                return `setting the picture of artifact ${JSON.stringify(artifactId)} from ${describeArtifactSources(localReads(input))}, in this installation's shared artifact catalog for everyone who uses it. Access: local file read (outside-workspace or symlink targets require full access) and a write to the artifact catalog`;
            return files === undefined || files.length === 0
                ? describeArtifactWrite(artifactId, "changing it")
                : `publishing ${describeArtifactSources(files)} in a new version of artifact ${JSON.stringify(artifactId)}, which may be one this agent did not create, in this installation's shared artifact catalog for everyone who uses it. Access: local file read (outside-workspace or symlink targets require full access) and a write to the artifact catalog`;
        },
        // The call's own ID keys the version, so a call repeated after an interruption finds the
        // version it already made instead of making another.
        execute: async (ctx, input: UpdateArtifactToolInput, call) => {
            // The picture goes first: setting the same picture again changes nothing, so a call
            // repeated after its version was made still ends with the picture it asked for.
            if (input.imagePath !== undefined) {
                const writable = await requireWritableArtifact(
                    ctx,
                    artifacts,
                    agentId,
                    input.artifactId,
                );
                const path = input.imagePath;
                await artifacts.changeImage(ctx, {
                    artifactId: writable.id,
                    image:
                        path === null
                            ? null
                            : {
                                  data: await call.kv.getOrCreate(ctx, "image", () =>
                                      readArtifactImagePath(ctx, compute, agentId, path),
                                  ),
                              },
                });
                const { imagePath: _imagePath, artifactId: _artifactId, ...rest } = input;
                if (Object.keys(rest).length === 0) {
                    const changed = await artifacts.get(ctx, writable.id);
                    if (changed === undefined)
                        throw new ArtifactInputError("The artifact is gone.");
                    return presentedArtifact(changed, "version");
                }
            }
            const done = await artifacts.madeByOperation(ctx, input.artifactId, call.id);
            if (done !== undefined) return presentedArtifact(done, "version");
            const current = await requireWritableArtifact(
                ctx,
                artifacts,
                agentId,
                input.artifactId,
            );
            const target = reviewed.get(input);
            if (
                current.live !== undefined &&
                agentPermissionMode(ctx) === "auto" &&
                target?.revision !== current.revision
            ) {
                throw new ArtifactInputError(
                    "The live artifact changed or was not reviewed. Read it again and repeat the call for a new review.",
                );
            }
            if (input.files !== undefined || input.remove !== undefined) {
                requireFileArtifact(current);
                await artifacts.assertAgentVersionBudget(ctx, agentId, current.id);
            }
            if (current.live !== undefined)
                await artifacts.assertAgentVersionBudget(ctx, agentId, current.id);
            const files =
                input.files === undefined
                    ? undefined
                    : await stageArtifactSources(
                          ctx,
                          artifacts,
                          compute,
                          agentId,
                          current.type,
                          input.files,
                      );
            const actor = await artifacts.actorFor(ctx, agentId);
            const updated = await artifacts.update(ctx, {
                artifactId: input.artifactId,
                operationId: call.id,
                ...(current.live === undefined ? {} : { expectedRevision: current.revision }),
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.url === undefined ? {} : { url: input.url }),
                ...(input.background === undefined ? {} : { background: input.background }),
                ...(input.display === undefined ? {} : { display: input.display }),
                ...(input.cover === undefined ? {} : { cover: input.cover }),
                ...(input.summary === undefined ? {} : { summary: input.summary }),
                ...(files === undefined ? {} : { files }),
                ...(input.remove === undefined ? {} : { remove: input.remove }),
                ...(input.major === undefined ? {} : { major: input.major }),
                author: actor.author,
                source: actor.source,
            });
            return presentedArtifact(updated, "version");
        },
        toLLM: (artifact) => [
            {
                type: "text",
                text: [
                    `Artifact ${artifact.id} is now at ${formatArtifactVersion(artifact)}: ${JSON.stringify(artifact.title)}, ${formatFileCount(modelArtifactFileCount(artifact))}, opening ${JSON.stringify(artifact.entry.path)}${formatArtifactBackground(artifact.background)}${artifact.display === undefined ? "" : `, shown ${artifact.display}`}${formatArtifactCover(artifact)}.`,
                    ARTIFACT_PRESENTED_NOTICE,
                    ...(artifact.live === undefined
                        ? []
                        : [
                              `Live content: ${JSON.stringify(artifact.live.url)}, through the original network ${JSON.stringify(artifact.live.networkId)}.`,
                          ]),
                    `Mention it in chat as ${formatArtifactLink(artifact.id, artifact.title)}, or as ${formatArtifactLink(artifact.id, artifact.title, artifact.latestVersion)} for this version only.`,
                ].join(" "),
            },
        ],
    });
}

/** Every file the call reads from the agent's machine: copied files and the picture. */
function localReads(input: UpdateArtifactToolInput) {
    return [
        ...(input.files ?? []),
        ...(input.imagePath == null ? [] : [{ fromPath: input.imagePath }]),
    ];
}
