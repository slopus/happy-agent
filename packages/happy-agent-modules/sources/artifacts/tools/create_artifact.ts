import { createId } from "@paralleldrive/cuid2";
import { agentPermissionMode, defineAgentTool } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import type { ArtifactLive } from "@slopus/happy-agent-client";

import type { ComputeModule } from "../../compute/index.js";
import { quoteVisibleExact } from "../../impl/quoteVisibleExact.js";
import {
    ArtifactInputError,
    artifactPathSchema,
    artifactTitleSchema,
    artifactTypeSchema,
    isCollaborativeArtifactType,
    MAX_ARTIFACT_FILES,
    type ArtifactFileInput,
    type ArtifactRecord,
    type ArtifactType,
} from "../Artifact.js";
import type { ArtifactsModule } from "../ArtifactsModule.js";
import { ARTIFACT_TYPE_RULES } from "../ArtifactTypes.js";
import { LIVE_ARTIFACT_FALLBACK, normalizeArtifactUrl } from "../impl/liveArtifact.js";
import { artifactImagePathSchema, readArtifactImagePath } from "../impl/readArtifactImagePath.js";
import {
    formatArtifactBackground,
    formatArtifactCover,
    formatArtifactLink,
    formatArtifactSource,
    formatArtifactVersion,
    formatFileCount,
} from "../impl/formatArtifact.js";
import { modelArtifactFileCount } from "../impl/genUiEntry.js";
import {
    describeArtifactSources,
    shouldReviewArtifactSources,
    stageArtifactSources,
} from "../impl/stageArtifactSources.js";
import {
    ARTIFACT_COVER_GUIDANCE,
    ARTIFACT_FILES_GUIDANCE,
    ARTIFACT_PRESENTED_NOTICE,
    ARTIFACT_TOOL_CAPABILITY,
    artifactToolBackgroundSchema,
    artifactToolCoverSchema,
    artifactToolDisplaySchema,
    artifactToolResultSchema,
    artifactToolSourceSchema,
    artifactToolSummarySchema,
    presentedArtifact,
} from "./common.js";

const createArtifactToolInputSchema = Type.Object(
    {
        type: artifactTypeSchema,
        title: artifactTitleSchema,
        display: Type.Optional(artifactToolDisplaySchema),
        background: Type.Optional(artifactToolBackgroundSchema),
        cover: Type.Optional(artifactToolCoverSchema),
        summary: Type.Optional(artifactToolSummarySchema),
        content: Type.Optional(
            Type.String({
                description:
                    "The complete initial UTF-8 text of index.md (Markdown), index.html (HTML), or index.genui.json (Gen UI), published in version 1.0, or a rich_document's initial Markdown. May accompany auxiliary files, but not an entry in files or a live URL. A todo list or calendar takes none.",
            }),
        ),
        imagePath: Type.Optional(artifactImagePathSchema),
        files: Type.Optional(
            Type.Array(
                Type.Union([
                    artifactToolSourceSchema,
                    Type.Object(
                        {
                            path: artifactPathSchema,
                            content: Type.String({
                                minLength: 1,
                                description: "The complete UTF-8 text of this artifact file.",
                            }),
                        },
                        { additionalProperties: false },
                    ),
                ]),
                {
                    maxItems: MAX_ARTIFACT_FILES,
                    description:
                        "Files to publish together in version 1.0. Each item supplies either fromPath (a local copy, with optional destination path) or content (inline UTF-8 text, with required path), never both. Paths must be unique, including the entry supplied by top-level content.",
                },
            ),
        ),
        url: Type.Optional(
            Type.String({
                minLength: 1,
                maxLength: 4096,
                description:
                    "A live http or https page instead of files; HTML only. localhost is your machine. Its network stays fixed for this artifact.",
            }),
        ),
    },
    { additionalProperties: false },
);
type CreateArtifactToolInput = Static<typeof createArtifactToolInputSchema>;

/**
 * Create an artifact and its first version, recorded as made by this agent where it works. The
 * model never chooses the ID.
 */
export function createArtifactTool(
    artifacts: ArtifactsModule,
    compute: ComputeModule,
    agentId: string,
) {
    // Permission descriptions are synchronous. Keep only this invocation's resolved target,
    // weakly keyed by the exact arguments Permissions passes through review and execution.
    const reviewed = new WeakMap<CreateArtifactToolInput, ArtifactLive>();
    return defineAgentTool({
        name: "create_artifact",
        defer: true,
        capabilities: [ARTIFACT_TOOL_CAPABILITY],
        searchKeywords: [
            "publish artifact",
            "share report",
            "html page",
            "markdown document",
            "inline visualization",
            "live url",
            "dev server",
            "image gallery",
            "video",
            "pdf",
            "artifact cover",
            "feed image",
            "gen ui",
            "native ui card",
            "todo list",
            "checklist",
            "editable document",
            "shared document",
            "calendar",
            "artifact picture",
        ],
        description: [
            "Create an artifact: a titled, versioned item in this installation's shared catalog, visible to everyone who uses it. It is recorded as made by you, in the bot, task, project, or workspace you are working in. The call gives you its ID.",
            'For markdown or html, pass content to publish the complete entry (index.md or index.html) in this call. Prefer this when you already have the text; supply supporting text files inline, such as files: [{ "path": "style.css", "content": "body { color: inherit; }" }], so the entry and all assets appear together in version 1.0. Mix inline files with local copies as needed. Each file supplies either content with a required path, or fromPath with an optional path, never both. Every destination path must be unique; do not also supply the entry in files when using top-level content. Without content or an entry in files, it starts with a short entry holding its title. Make later changes with write_artifact_file and edit_artifact_file. An image, image series, video, or document needs its file from the start: pass it in files, such as { "fromPath": "out/chart.png" }. A copy keeps its own name unless you give it a path, so to publish a document you already wrote, copy it in as the entry: { "fromPath": "notes/plan.md", "path": "index.md" }.',
            COLLABORATIVE_GUIDANCE,
            ARTIFACT_FILES_GUIDANCE,
            GEN_UI_GUIDANCE,
            `${ARTIFACT_COVER_GUIDANCE} For example: files: [{ "fromPath": "out/cover.webp", "path": "cover.webp" }], cover: "cover.webp", summary: "Q3 revenue grew 18%, driven by enterprise seats.\\nSelf-serve was flat, and churn fell to 2.1%."`,
            "imagePath gives the artifact a picture of its own, the small image shown beside its title in lists, links, and the sidebar. It is not a cover and makes no version.",
            "Change its title, background, display, cover, summary, or picture later with update_artifact.",
            'For a running web page, use { type: "html", title, url, display? } without content or files. The URL is the content, never downloaded by the daemon. The client opens it through your network in a browser profile isolated to this artifact; cookies and storage are never shared with the workspace browser or other artifacts. Change the URL with update_artifact; its original network stays fixed and its fallback files cannot be edited. A live page holds no files, so it cannot have a cover; give it a summary.',
        ].join("\n\n"),
        parameters: createArtifactToolInputSchema,
        returnType: artifactToolResultSchema,
        durable: true,
        shouldReviewInAutoMode: async (input, ctx) => {
            if (input.url !== undefined) {
                reviewed.set(input, {
                    url: normalizeArtifactUrl(input.url),
                    networkId: await compute.networkId(ctx, agentId),
                });
                return true;
            }
            return await shouldReviewArtifactSources(ctx, compute, agentId, localReads(input));
        },
        shouldRunInFullAccessInAutoMode: (input, ctx) =>
            input.url === undefined &&
            shouldReviewArtifactSources(ctx, compute, agentId, localReads(input)),
        describeAutoPermissionAction: (input) => {
            if (input.url === undefined)
                return `creating a new ${input.type} artifact titled ${quoteVisibleExact(input.title)} from ${describeArtifactSources(localReads(input))} and any supplied inline text. Access: local file read for fromPath copies and imagePath (outside-workspace or symlink targets require full access) and a write to this installation's shared artifact catalog`;
            const live = reviewed.get(input);
            if (live === undefined)
                throw new ArtifactInputError(
                    "The live artifact target has not been resolved for review.",
                );
            return `creating a live artifact at ${quoteVisibleExact(live.url)}, titled ${quoteVisibleExact(input.title)}. The user's client loads it through this agent's network ${quoteVisibleExact(live.networkId)}, running the page's scripts in an isolated artifact browser profile. ${artifacts.describeLiveNetwork(live.url)} Access: the shared artifact catalog and the recorded network; no Full access is granted`;
        },
        // The artifact's identity is minted once and remembered in this invocation's own store,
        // so a call repeated after an interruption finds the artifact it already made.
        execute: async (ctx, input: CreateArtifactToolInput, call) => {
            if (agentPermissionMode(ctx) === "read_only") {
                throw new ArtifactInputError("Read only mode cannot create artifacts.");
            }
            if (
                input.url !== undefined &&
                (input.type !== "html" || input.files !== undefined || input.content !== undefined)
            ) {
                throw new ArtifactInputError(
                    "A live URL requires type html and cannot be combined with content or files.",
                );
            }
            if (
                input.content !== undefined &&
                input.type !== "markdown" &&
                input.type !== "html" &&
                input.type !== "gen_ui" &&
                input.type !== "rich_document"
            ) {
                throw new ArtifactInputError(
                    "Initial content requires type markdown, html, gen_ui, or rich_document.",
                );
            }
            const collaborative = isCollaborativeArtifactType(input.type);
            if (
                collaborative &&
                (input.files !== undefined ||
                    input.url !== undefined ||
                    input.cover !== undefined ||
                    input.background !== undefined ||
                    input.display !== undefined)
            ) {
                throw new ArtifactInputError(
                    "A todo list, rich document, or calendar takes no files, url, cover, background, or display; its content changes through its own tools.",
                );
            }
            const url = input.url === undefined ? undefined : normalizeArtifactUrl(input.url);
            const id = await call.kv.getOrCreate(ctx, "artifactId", () => createId());
            let artifact = await artifacts.get(ctx, id);
            const image =
                artifact !== undefined || input.imagePath === undefined
                    ? undefined
                    : {
                          data: await call.kv.getOrCreate(ctx, "image", () =>
                              readArtifactImagePath(ctx, compute, agentId, input.imagePath!),
                          ),
                      };
            if (artifact === undefined && isCollaborativeArtifactType(input.type)) {
                const actor = await artifacts.actorFor(ctx, agentId);
                ({ artifact } = await artifacts.createCollaborative(ctx, {
                    id,
                    type: input.type,
                    title: input.title,
                    ...(input.summary === undefined ? {} : { summary: input.summary }),
                    ...(input.content === undefined ? {} : { text: input.content }),
                    ...(image === undefined ? {} : { image }),
                    author: actor.author,
                    source: actor.source,
                }));
            }
            if (artifact === undefined) {
                const live =
                    url === undefined
                        ? undefined
                        : { url, networkId: await compute.networkId(ctx, agentId) };
                if (live !== undefined && agentPermissionMode(ctx) === "auto") {
                    const target = reviewed.get(input);
                    if (target?.url !== live.url || target.networkId !== live.networkId) {
                        throw new ArtifactInputError(
                            "The live artifact's network changed or was not reviewed. Repeat the call for a new review.",
                        );
                    }
                }
                const sources: ArtifactFileInput[] =
                    live === undefined
                        ? [
                              ...(await stageArtifactSources(
                                  ctx,
                                  artifacts,
                                  compute,
                                  agentId,
                                  input.type,
                                  copiedFiles(input.files) ?? [],
                              )),
                              ...(input.files ?? []).flatMap((file) =>
                                  "content" in file
                                      ? [{ path: file.path, text: file.content }]
                                      : [],
                              ),
                          ]
                        : [
                              {
                                  path: "index.html",
                                  text: LIVE_ARTIFACT_FALLBACK,
                              },
                          ];
                const entry = ARTIFACT_TYPE_RULES[input.type].entry;
                if (
                    input.content !== undefined &&
                    entry !== undefined &&
                    sources.some((file) => file.path === entry.path)
                ) {
                    throw new ArtifactInputError(
                        `Supply ${JSON.stringify(entry.path)} through content or files, not both.`,
                    );
                }
                if (entry !== undefined && !sources.some((file) => file.path === entry.path)) {
                    if (input.content === undefined && input.type === "gen_ui") {
                        throw new ArtifactInputError(
                            "A gen_ui artifact needs its document: pass it as content.",
                        );
                    }
                    const text = input.content ?? seededEntry(input.type, input.title);
                    sources.push({
                        path: entry.path,
                        text,
                    });
                }
                const files = await artifacts.stageFiles(ctx, sources);
                const actor = await artifacts.actorFor(ctx, agentId);
                ({ artifact } = await artifacts.create(ctx, {
                    id,
                    type: input.type,
                    title: input.title,
                    files,
                    ...(live === undefined ? {} : { live }),
                    ...(input.background === undefined ? {} : { background: input.background }),
                    ...(input.display === undefined ? {} : { display: input.display }),
                    ...(input.cover === undefined ? {} : { cover: input.cover }),
                    ...(input.summary === undefined ? {} : { summary: input.summary }),
                    ...(image === undefined ? {} : { image }),
                    author: actor.author,
                    source: actor.source,
                }));
            }
            return presentedArtifact(artifact, "latest");
        },
        toLLM: (artifact) => [
            {
                type: "text",
                text: isCollaborativeArtifactType(artifact.type)
                    ? collaborativeCreated(artifact)
                    : [
                          `Artifact created: ${JSON.stringify(artifact.title)} — id ${artifact.id}, ${artifact.type}, ${formatArtifactVersion(artifact)}, ${formatFileCount(modelArtifactFileCount(artifact))}, opening ${JSON.stringify(artifact.entry.path)}${formatArtifactBackground(artifact.background)}${artifact.display === undefined ? "" : `, shown ${artifact.display}`}${formatArtifactCover(artifact)}.`,
                          ...(artifact.cover === undefined && artifact.live === undefined
                              ? [
                                    "It has no cover. If people would want to see it in the Feed, add one with update_artifact's cover.",
                                ]
                              : []),
                          ...(artifact.source === undefined
                              ? []
                              : [`Made in ${formatArtifactSource(artifact.source)}.`]),
                          artifact.live === undefined
                              ? "For later changes, use write_artifact_file and edit_artifact_file; each call makes its next version."
                              : `Live content: ${JSON.stringify(artifact.live.url)}, through network ${JSON.stringify(artifact.live.networkId)}. Change its URL with update_artifact; its network stays fixed and its fallback file cannot be edited.`,
                          ARTIFACT_PRESENTED_NOTICE,
                          `Mention it in chat as ${formatArtifactLink(artifact.id, artifact.title)}.`,
                      ].join(" "),
            },
        ],
    });
}

/** How a model makes a todo list, rich document, or calendar, which hold no files. */
const COLLABORATIVE_GUIDANCE =
    'A todo list, an editable document, and a calendar are artifacts too, of type "todo", "rich_document", and "calendar". They hold no files: pass only type, title, and optionally summary and imagePath, and for a rich_document its initial Markdown as content. People and agents then keep editing them together: add todos with create_todo, edit a document with edit_document or update_document, and add events with create_calendar_event, each taking the artifact\'s ID as artifactId. update_artifact renames them; write_artifact_file and edit_artifact_file do not apply. A "document" artifact is something else: an uploaded file such as a PDF.';

/** What the model learns after making a todo list, rich document, or calendar. */
function collaborativeCreated(artifact: ArtifactRecord): string {
    const next =
        artifact.type === "todo"
            ? "Add todos with create_todo"
            : artifact.type === "rich_document"
              ? "Read it with read_document and change it with edit_document or update_document"
              : "Add events with create_calendar_event";
    return [
        `Artifact created: ${JSON.stringify(artifact.title)} — id ${artifact.id}, ${artifact.type}.`,
        `${next}, passing artifactId ${JSON.stringify(artifact.id)}.`,
        ARTIFACT_PRESENTED_NOTICE,
        `Mention it in chat as ${formatArtifactLink(artifact.id, artifact.title)}.`,
    ].join(" ");
}

/** Every file the call reads from the agent's machine: copied files and the picture. */
function localReads(input: CreateArtifactToolInput) {
    return [
        ...(copiedFiles(input.files) ?? []),
        ...(input.imagePath === undefined ? [] : [{ fromPath: input.imagePath }]),
    ];
}

/** How a model writes a gen_ui artifact; USAGE.md and the component pages carry the detail. */
const GEN_UI_GUIDANCE =
    'A "gen_ui" artifact is a Gen UI document: native components such as stats, charts, tables, lists, steps, galleries, choices, and buttons that Happy clients draw with their own widgets. Avoid it for anything that answers the conversation: show such a view inline with the gen_ui tool instead, which is not an artifact. Make a gen_ui artifact only for a view people must find again outside the conversation, where structure helps the reader, such as numbers to compare, options to pick from, things with a status, or a chart; keep explanations in prose. Pass the document as content; it becomes "index.genui.json". Nodes nest, with each node\'s props beside its type: { "genui": 1, "fallback": "the same in one or two plain sentences", "root": { "type": "card", "title": "Q3", "children": [{ "type": "stat", "label": "Revenue", "value": "$1.24M" }], "actions": [{ "type": "button", "label": "Break down by plan", "action": { "type": "message", "text": "Break down Q3 revenue by plan" } }] } }. Only containers take children, only a card takes actions, and an optional id names a node. A document that does not validate fails the call with each reason and the node it is about, such as "root<card>.children[0]<stat>.value"; fix them and call again. Pictures it shows must be files of the artifact, added with files and referred to by relative path such as "assets/photo.jpg"; remote image URLs are refused. Read genui/USAGE.md beside the Happy Agent documentation README before writing one, and genui/components/<type>.md for each component\'s props.';

/** Only copied files read the agent's machine or need filesystem permission review. */
function copiedFiles(files: CreateArtifactToolInput["files"]) {
    return files?.flatMap((file) => ("fromPath" in file ? [file] : []));
}

/** The first text of a markdown or html artifact's entry, holding its title. */
function seededEntry(type: ArtifactType, title: string): string {
    return type === "html"
        ? `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>${escapeHtml(title)}</title>\n</head>\n<body>\n</body>\n</html>\n`
        : `# ${title}\n`;
}

function escapeHtml(text: string): string {
    return text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}
