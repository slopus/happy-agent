import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { Duplex } from "node:stream";

import { createId } from "@paralleldrive/cuid2";
import { ensurePrivateDirectory } from "@slopus/happy-agent-compute";
import {
    cuid2Schema,
    type AgentModule,
    type AgentModuleHooks,
    type AgentModuleScope,
    type AgentSystemRef,
    type AnyAgentTool,
} from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { afterCommit, backoff, delay, type Context } from "@steve.kite/stdlib";

import { BotsModule } from "../bots/index.js";
import { ComputeModule } from "../compute/index.js";
import { ConfigModule } from "../config/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import { ProjectsModule } from "../projects/index.js";
import { TasksModule } from "../tasks/index.js";
import { WorkspacesModule } from "../workspaces/index.js";
import type { SearchHit } from "../utils/searchHit.js";
import {
    firstSearchWordIndex,
    searchLineAt,
    searchQueryWords,
    searchWordMatch,
} from "../utils/searchWords.js";
import {} from "./ArtifactStore.js";
import * as searchIndex from "./search/artifactSearchIndex.js";
import { artifactSearchText } from "./search/artifactSearchText.js";

import {
    ARTIFACT_UPLOAD_EXPIRY_FUNCTION,
    artifactFileInputSchema,
    artifactListQuerySchema,
    artifactSourceInputSchema,
    artifactTimestampSchema,
    artifactUploadExpirySchema,
    artifactVersionQuerySchema,
    ArtifactConflictError,
    ArtifactInputError,
    ArtifactNotFoundError,
    changeArtifactImageInputSchema,
    createArtifactInputSchema,
    createCollaborativeArtifactInputSchema,
    importCollaborativeArtifactInputSchema,
    isCollaborativeArtifactType,
    DEFAULT_ARTIFACT_PAGE_SIZE,
    deleteArtifactInputSchema,
    MAX_ARTIFACT_FILES,
    updateArtifactInputSchema,
    type ArtifactAuthor,
    type ArtifactCover,
    type ArtifactCreation,
    type ArtifactFile,
    type ArtifactFileInput,
    type ArtifactFileMedia,
    type ArtifactImageAsset,
    type ArtifactListQuery,
    type ArtifactPage,
    type ArtifactPlacement,
    type ArtifactRecord,
    type ArtifactSource,
    type ArtifactSourceInput,
    type ArtifactStoredFile,
    type ArtifactStoredPreview,
    type ArtifactType,
    type ArtifactUpload,
    type ArtifactVersion,
    type ArtifactVersionPage,
    type ArtifactVersionQuery,
    type ArtifactVersionSelector,
    type ChangeArtifactImageInput,
    type CreateArtifactInput,
    type CreateCollaborativeArtifactInput,
    type DeleteArtifactInput,
    type ImportCollaborativeArtifactInput,
    type UpdateArtifactInput,
} from "./Artifact.js";
import {
    artifactEventSchema,
    type ArtifactEvent,
    type ArtifactEventListener,
    type ArtifactUnsubscribe,
} from "./ArtifactEvent.js";
import { artifactMigrations } from "./ArtifactMigrations.js";
import {
    deleteArtifactUpload,
    insertArtifact,
    insertArtifactImage,
    updateArtifactCreatedAt,
    insertArtifactUpload,
    insertArtifactVersion,
    queryArtifact,
    queryArtifactContentInUse,
    queryArtifactFile,
    queryArtifactImage,
    queryArtifactMediaForContent,
    queryArtifactPage,
    queryArtifactUpload,
    queryArtifactVersion,
    queryArtifactVersionForOperation,
    queryArtifactVersionPage,
    queryRecentAgentVersionCount,
    updateArtifactDeleted,
    updateArtifactImage,
    updateArtifactUploadReceived,
} from "./ArtifactStore.js";
import {
    ARTIFACT_TYPE_RULES,
    ARTIFACT_UPLOAD_LIFETIME_MS,
    artifactMimeTypeForPath,
    checkArtifactFiles,
    compareArtifactPaths,
    formatBytes,
    MAX_ARTIFACT_UPLOAD_BYTES,
} from "./ArtifactTypes.js";
import {
    artifactFileExists,
    readArtifactContent,
    receiveArtifactContent,
    removeArtifactFile,
    storeArtifactContent,
    type ArtifactContentSource,
} from "./impl/artifactContentFiles.js";
import { measureArtifactCover } from "./impl/measureArtifactCover.js";
import {
    ARTIFACT_PICTURE_FORMATS,
    measureArtifactMedia,
    type ArtifactMediaKind,
} from "./impl/measureArtifactMedia.js";
import { normalizeArtifactSummary } from "./impl/normalizeArtifactSummary.js";
import {
    compileGenUiBundle,
    compileGenUiEntry,
    GEN_UI_RENDER_PATH,
    genUiFallbackSummary,
    isGenUiDerivedPath,
    readGenUiEntry,
    type GenUiBundleFile,
} from "./impl/genUiEntry.js";
import type { GenUiDocument } from "../impl/genUi/validateGenUiDocument.js";
import { ARTIFACT_COVER_INSTRUCTIONS, ARTIFACT_REFERENCE_INSTRUCTIONS } from "./tools/common.js";
import { connectArtifactNetwork, describeArtifactNetworkExposure } from "./impl/artifactNetwork.js";
import {
    COLLABORATIVE_ARTIFACT_FALLBACK,
    LIVE_ARTIFACT_FALLBACK,
    normalizeArtifactUrl,
    requireFileArtifact,
} from "./impl/liveArtifact.js";
import { normalizeManagedImage } from "../impl/images/normalizeManagedImage.js";
import { createArtifactTool } from "./tools/create_artifact.js";
import { deleteArtifactTool } from "./tools/delete_artifact.js";
import { editArtifactFileTool } from "./tools/edit_artifact_file.js";
import { listArtifactsTool } from "./tools/list_artifacts.js";
import { readArtifactFileTool } from "./tools/read_artifact_file.js";
import { readArtifactTool } from "./tools/read_artifact.js";
import { updateArtifactTool } from "./tools/update_artifact.js";
import { writeArtifactFileTool } from "./tools/write_artifact_file.js";

/** Who is acting and where, as an agent's own conversation decides it. */
export interface ArtifactActor {
    readonly author: ArtifactAuthor;
    readonly source: ArtifactSource;
}

/** Undefined refuses a destination without opening a connection. */
export type ArtifactProxy = (
    ctx: Context,
    host: string,
    port: number,
) => Promise<Duplex | undefined>;

/** How many versions one agent makes of one artifact in any hour before it must slow down. */
export const MAX_AGENT_ARTIFACT_VERSIONS_PER_HOUR = 100;

/** The largest text file the artifact tools read whole to edit, an html entry's own limit. */
export const MAX_ARTIFACT_TEXT_BYTES = 16 * 1024 * 1024;

/** What one tool call changes in one artifact's files, to become one version. */
export interface ArtifactFileChanges {
    readonly agentId: string;
    readonly artifactId: string;
    /** The revision the call read the artifact at; a version made meanwhile refuses the change. */
    readonly expectedRevision?: number | undefined;
    readonly operationId: string;
    readonly writes: ReadonlyMap<string, Uint8Array>;
    readonly removes: readonly string[];
}

/**
 * Finished work published to one global catalog: Markdown documents and HTML pages with the files
 * they refer to, images, image series, videos, and documents, with every version kept.
 *
 * Every version is a small tree of files named by path, so an entry's relative references resolve
 * to the files beside it. Content is stored once per digest in the daemon's private artifacts
 * folder, never in a project, and a file a new version keeps is not stored again. Bytes always
 * arrive as an upload first: an upload is recorded, together with the durable call that removes it
 * once it expires, before any of its bytes are written, so content nobody ends up using cannot
 * outlive its upload. Creating and changing an artifact then place uploads at paths inside one
 * database transaction, which makes those operations ordinary transactional work.
 */
export class ArtifactsModule implements AgentModule {
    readonly name = "artifacts";
    readonly migrations = artifactMigrations;

    readonly #config: ConfigModule;
    readonly #durableFunctions: DurableFunctionsModule;
    readonly #compute: ComputeModule;
    readonly #projects: ProjectsModule;
    readonly #workspaces: WorkspacesModule;
    readonly #bots: BotsModule;
    readonly #tasks: TasksModule;
    readonly #listeners = new Set<ArtifactEventListener>();
    readonly #transactionalListeners = new Set<ArtifactEventListener>();
    #agents: AgentSystemRef | undefined;
    #home: Promise<void> | undefined;
    #collaborativeEntry: Promise<ArtifactFile> | undefined;

    constructor(
        config: ConfigModule,
        durableFunctions: DurableFunctionsModule,
        compute: ComputeModule,
        projects: ProjectsModule,
        workspaces: WorkspacesModule,
        bots: BotsModule,
        tasks: TasksModule,
    ) {
        this.#config = config;
        this.#durableFunctions = durableFunctions;
        this.#compute = compute;
        this.#projects = projects;
        this.#workspaces = workspaces;
        this.#bots = bots;
        this.#tasks = tasks;
        // An upload's removal is owed from the moment it is recorded. Using it cancels the call;
        // otherwise the call waits out the upload's lifetime, across restarts, and removes it.
        durableFunctions.register({
            name: ARTIFACT_UPLOAD_EXPIRY_FUNCTION,
            argumentsSchema: artifactUploadExpirySchema,
            resultSchema: Type.Null(),
            executor: async (ctx, call) => {
                const remaining = call.arguments.expiresAt - Date.now();
                if (remaining > 0) await delay(ctx, remaining);
                await backoff(ctx, async (attemptCtx) => {
                    await this.#removeUpload(attemptCtx, call.arguments.uploadId);
                });
                return null;
            },
        });
        durableFunctions.register({
            name: SEARCH_BACKFILL_FUNCTION,
            argumentsSchema: Type.Null(),
            resultSchema: Type.Null(),
            executor: async (ctx) => {
                await this.#backfillSearch(ctx);
                return null;
            },
        });
    }

    readonly #hooks: AgentModuleHooks = {
        instructions: () => `${ARTIFACT_REFERENCE_INSTRUCTIONS}\n\n${ARTIFACT_COVER_INSTRUCTIONS}`,
        tools: async (_ctx: Context, scope: AgentModuleScope): Promise<readonly AnyAgentTool[]> => [
            createArtifactTool(this, this.#compute, scope.agent.id),
            writeArtifactFileTool(this, scope.agent.id),
            editArtifactFileTool(this, scope.agent.id),
            updateArtifactTool(this, this.#compute, scope.agent.id),
            listArtifactsTool(this, scope.agent.id),
            readArtifactTool(this),
            readArtifactFileTool(this),
            deleteArtifactTool(this, scope.agent.id),
        ],
        // Index the artifacts made before search, unless that is done.
        afterStart: async (ctx: Context) => {
            await ctx.inTx(async (txCtx) => {
                if ((await searchIndex.queryArtifactSearchBackfill(txCtx)) !== undefined)
                    await this.#durableFunctions.invoke(txCtx, {
                        function: SEARCH_BACKFILL_FUNCTION,
                        arguments: null,
                        operationId: SEARCH_BACKFILL_FUNCTION,
                        lockKeys: [SEARCH_BACKFILL_FUNCTION],
                    });
            });
        },
    };

    readonly beforeStart = (_ctx: Context, agents: AgentSystemRef): AgentModuleHooks => {
        this.#agents = agents;
        return this.#hooks;
    };

    onEvent(listener: ArtifactEventListener): ArtifactUnsubscribe {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    /** Participate in an artifact change before its transaction commits. */
    onEventTransactional(listener: ArtifactEventListener): ArtifactUnsubscribe {
        this.#transactionalListeners.add(listener);
        return () => this.#transactionalListeners.delete(listener);
    }

    /**
     * Whether an artifact is a todo list, rich document, or calendar, whose content lives beside
     * the catalog and whose versions only rename it or change its summary.
     */
    isCollaborative(artifact: Pick<ArtifactRecord, "type">): boolean {
        return isCollaborativeArtifactType(artifact.type);
    }

    /** One artifact, a tombstone included. */
    async get(ctx: Context, artifactId: string): Promise<ArtifactRecord | undefined> {
        return structuredClone(await queryArtifact(ctx, artifactId));
    }

    /** An attachment to the recorded network; each connection uses the current artifact policy. */
    async proxy(ctx: Context, artifactId: string): Promise<ArtifactProxy | undefined> {
        const artifact = await this.get(ctx, artifactId);
        if (artifact?.status !== "active" || artifact.live === undefined) return undefined;
        const network = await this.#compute.namedNetwork(artifact.live.networkId);
        if (network === undefined) return undefined;
        return async (connectCtx, host, port) => {
            const current = await this.get(connectCtx, artifactId);
            if (current?.status !== "active" || current.live === undefined) return undefined;
            return await connectArtifactNetwork(
                current.live.url,
                host,
                port,
                async (hostname) =>
                    (await lookup(hostname, { all: true })).map((answer) => answer.address),
                async (address, targetPort) =>
                    await network(connectCtx, { host: address, port: targetPort }),
            );
        };
    }

    /** Disclose local exposure using the proxy's address classifier. */
    describeLiveNetwork(url: string): string {
        return describeArtifactNetworkExposure(url);
    }

    /** One page of the catalog, newest created first. */
    async list(ctx: Context, query: ArtifactListQuery = {}): Promise<ArtifactPage> {
        if (!Value.Check(artifactListQuerySchema, query)) {
            throw new ArtifactInputError("The artifact list filter is invalid.");
        }
        if (query.sourceId !== undefined && query.sourceKind === undefined) {
            throw new ArtifactInputError("Filter by a source ID only together with its kind.");
        }
        if (query.authorId !== undefined && query.authorKind === undefined) {
            throw new ArtifactInputError("Filter by an author ID only together with its kind.");
        }
        const page = await queryArtifactPage(ctx, query);
        if (page === undefined) throw new ArtifactInputError("The page cursor is not recognized.");
        const last = page.artifacts.at(-1);
        return structuredClone({
            artifacts: page.artifacts,
            ...(page.hasMore && last !== undefined ? { nextAfter: last.id } : {}),
        });
    }

    /** One page of an active artifact's versions, newest first. */
    async listVersions(
        ctx: Context,
        artifactId: string,
        query: ArtifactVersionQuery = {},
    ): Promise<ArtifactVersionPage> {
        if (!Value.Check(artifactVersionQuerySchema, query)) {
            throw new ArtifactInputError("The artifact version query is invalid.");
        }
        return await ctx.inTx(async (txCtx) => {
            await this.#requiredActive(txCtx, artifactId);
            const page = await queryArtifactVersionPage(
                txCtx,
                artifactId,
                query.before,
                query.limit ?? DEFAULT_ARTIFACT_PAGE_SIZE,
            );
            const last = page.versions.at(-1);
            return structuredClone({
                versions: page.versions,
                ...(page.hasMore && last !== undefined ? { nextBefore: last.number } : {}),
            });
        });
    }

    /**
     * One version of an active artifact with its whole manifest; `latest` is whichever version is
     * latest as this reads.
     */
    async getVersion(
        ctx: Context,
        artifactId: string,
        selector: ArtifactVersionSelector,
    ): Promise<ArtifactVersion> {
        return await ctx.inTx(async (txCtx) => {
            const artifact = await this.#requiredActive(txCtx, artifactId);
            const number = selector === "latest" ? artifact.latestVersion : selector;
            const version = await queryArtifactVersion(txCtx, artifactId, number);
            if (version === undefined)
                throw new ArtifactNotFoundError("The version was not found.");
            return structuredClone(version);
        });
    }

    /**
     * One file of one version of an active artifact, by its exact path, and where its bytes are on
     * this machine, for a caller that streams them. Only a path the version's manifest holds is
     * ever matched, so no path can reach anything else. Stored content never changes.
     */
    async storedFile(
        ctx: Context,
        artifactId: string,
        selector: ArtifactVersionSelector,
        path: string,
    ): Promise<ArtifactStoredFile> {
        return await ctx.inTx(async (txCtx) => {
            const artifact = await this.#requiredActive(txCtx, artifactId);
            const number = selector === "latest" ? artifact.latestVersion : selector;
            const file = await queryArtifactFile(txCtx, artifactId, number, path);
            if (file === undefined) {
                if ((await queryArtifactVersion(txCtx, artifactId, number)) === undefined) {
                    throw new ArtifactNotFoundError("The version was not found.");
                }
                throw new ArtifactNotFoundError(`The version has no file at "${path}".`);
            }
            return {
                file,
                version: number,
                contentPath: this.#config.artifactContentPath(file.sha256),
            };
        });
    }

    /**
     * The still preview of one file of one version of an active artifact, matched by exact path
     * like `storedFile`, and where its WebP bytes are on this machine. A file the version holds
     * without a preview, or whose preview is no longer stored, has none.
     */
    async storedPreview(
        ctx: Context,
        artifactId: string,
        selector: ArtifactVersionSelector,
        path: string,
    ): Promise<ArtifactStoredPreview> {
        const stored = await this.storedFile(ctx, artifactId, selector, path);
        const preview = stored.file.preview;
        const contentPath = this.#config.artifactPreviewPath(stored.file.sha256);
        if (preview === undefined || !(await artifactFileExists(contentPath))) {
            throw new ArtifactNotFoundError(`The file at "${path}" has no preview.`);
        }
        return { file: stored.file, version: stored.version, preview, contentPath };
    }

    /**
     * The render document of a Gen UI bundle kept outside the catalog, such as a gen_ui vault
     * app, as stored text. Its entry is validated, the pictures it shows measured, and the result
     * compiled under the rules of a gen_ui version; a refusal is an ArtifactInputError naming
     * each problem by its node path.
     */
    async compileGenUiBundle(
        files: readonly GenUiBundleFile[],
        entryPath: string,
    ): Promise<string> {
        return compileGenUiBundle(files, entryPath);
    }

    /**
     * At most `maxBytes` of one stored file, starting `offset` bytes in, and whether more of the
     * file follows.
     */
    async readFile(
        ctx: Context,
        artifactId: string,
        selector: ArtifactVersionSelector,
        path: string,
        window: { readonly offset?: number; readonly maxBytes: number },
    ): Promise<{
        readonly file: ArtifactFile;
        readonly version: number;
        readonly offset: number;
        readonly bytes: Uint8Array;
        readonly more: boolean;
    }> {
        const stored = await this.storedFile(ctx, artifactId, selector, path);
        const offset = Math.min(Math.max(0, window.offset ?? 0), stored.file.size);
        const bytes = await readArtifactContent(
            stored.contentPath,
            offset,
            Math.max(0, Math.min(window.maxBytes, stored.file.size - offset)),
        );
        return {
            file: stored.file,
            version: stored.version,
            offset,
            bytes,
            more: offset + bytes.byteLength < stored.file.size,
        };
    }

    /**
     * Receive one file's bytes for a later creation or update to place at a path.
     *
     * The upload and the durable call that removes it after `ARTIFACT_UPLOAD_LIFETIME_MS` commit
     * before any byte is written, then the bytes are written, hashed, and recorded, and only then
     * stored under their digest. Each step commits on its own, so call this outside a transaction:
     * inside one, a rollback would leave written bytes that no upload owns.
     */
    async stageUpload(ctx: Context, content: ArtifactContentSource): Promise<ArtifactUpload> {
        const createdAt = Date.now();
        const pending = {
            id: createId(),
            createdAt,
            expiresAt: createdAt + ARTIFACT_UPLOAD_LIFETIME_MS,
        };
        await ctx.inTx(async (txCtx) => {
            await insertArtifactUpload(txCtx, pending);
            await this.#durableFunctions.invoke(txCtx, {
                function: ARTIFACT_UPLOAD_EXPIRY_FUNCTION,
                arguments: { uploadId: pending.id, expiresAt: pending.expiresAt },
                operationId: uploadOperationId(pending.id),
            });
        });
        await this.#ensureHome();
        const uploadPath = this.#config.artifactUploadPath(pending.id);
        let upload: ArtifactUpload;
        try {
            const received = await receiveArtifactContent(
                uploadPath,
                content,
                MAX_ARTIFACT_UPLOAD_BYTES,
            );
            upload = { ...pending, ...received };
            // The digest is recorded before the content is stored under it, so an expiring upload
            // of the same content always sees this one holding it.
            await ctx.inTx(async (txCtx) => {
                await updateArtifactUploadReceived(txCtx, upload);
            });
        } catch (error: unknown) {
            // Refused bytes owe nothing later: the upload, its bytes, and its removal all end now.
            await ctx.inTx(async (txCtx) => {
                await this.#removeUpload(txCtx, pending.id);
                await this.#durableFunctions.cancel(txCtx, uploadOperationId(pending.id));
            });
            throw error;
        }
        await storeArtifactContent(uploadPath, this.#config.artifactContentPath(upload.sha256));
        return structuredClone(upload);
    }

    /** Receive one text file's whole text, stored as UTF-8. */
    async stageText(ctx: Context, text: string): Promise<ArtifactUpload> {
        return await this.stageUpload(ctx, new TextEncoder().encode(text));
    }

    /**
     * A received, unexpired upload and where its bytes are, for a caller that must look at them
     * before placing it. Undefined when the upload is unknown, expired, used, or lost its bytes.
     */
    async uploadContent(
        ctx: Context,
        uploadId: string,
    ): Promise<{ readonly upload: ArtifactUpload; readonly contentPath: string } | undefined> {
        if (!Value.Check(cuid2Schema, uploadId)) return undefined;
        const upload = (await queryArtifactUpload(ctx, uploadId))?.received;
        if (upload === undefined || upload.expiresAt <= Date.now()) return undefined;
        const contentPath = this.#config.artifactContentPath(upload.sha256);
        if (!(await artifactFileExists(contentPath))) return undefined;
        return { upload: structuredClone(upload), contentPath };
    }

    /**
     * Turn files as a caller describes them — whole texts or staged uploads at paths — into
     * placements of staged uploads, staging each text. Like `stageUpload`, call this outside a
     * transaction.
     */
    async stageFiles(
        ctx: Context,
        files: readonly ArtifactFileInput[],
    ): Promise<ArtifactPlacement[]> {
        if (files.length > MAX_ARTIFACT_FILES) {
            throw new ArtifactInputError(
                `A version holds at most ${String(MAX_ARTIFACT_FILES)} files.`,
            );
        }
        for (const file of files) {
            if (!Value.Check(artifactFileInputSchema, file)) {
                throw new ArtifactInputError(
                    "Each artifact file names its path and either its text or an upload.",
                );
            }
        }
        // Checked before any text is staged, so a refused request leaves no uploads behind.
        if (new Set(files.map((file) => file.path)).size !== files.length) {
            throw new ArtifactInputError("Each path can be written only once per version.");
        }
        const placements: ArtifactPlacement[] = [];
        for (const file of files) {
            placements.push(
                "uploadId" in file
                    ? { path: file.path, uploadId: file.uploadId }
                    : { path: file.path, uploadId: (await this.stageText(ctx, file.text)).id },
            );
        }
        return placements;
    }

    /**
     * Create an artifact and its first version from staged uploads placed at paths, in one
     * transaction that uses the uploads up. An existing artifact with the requested ID is
     * returned unchanged.
     */
    async create(ctx: Context, input: CreateArtifactInput): Promise<ArtifactCreation> {
        if (!Value.Check(createArtifactInputSchema, input)) {
            throw new ArtifactInputError(
                "The artifact creation request is invalid. Check its title, type, and file paths.",
            );
        }
        if (isCollaborativeArtifactType(input.type)) {
            throw new ArtifactInputError(
                `A ${ARTIFACT_TYPE_RULES[input.type].label} holds no files; create it without any.`,
            );
        }
        refuseGenUiDerivedPaths(input.type, input.files);
        const placed = input.live === undefined ? await this.#placedFiles(ctx, input.files) : [];
        const media =
            input.live === undefined
                ? await this.#measureMedia(
                      ctx,
                      input.type,
                      placed,
                      typeof input.cover === "string" ? input.cover : undefined,
                  )
                : new Map<string, ArtifactFileMedia>();
        const render = await this.#stageGenUiRender(ctx, input.type, placed, media);
        const placements = render === undefined ? input.files : [...input.files, render];
        const image = input.image === undefined ? undefined : await artifactImage(input.image.data);
        return await ctx.inTx(async (txCtx) => {
            if (input.id !== undefined) {
                const existing = await queryArtifact(txCtx, input.id);
                if (existing !== undefined) {
                    return { artifact: structuredClone(existing), created: false };
                }
            }
            const { files, entry, document } = await this.#placeFiles(
                txCtx,
                input.type,
                [],
                placements,
                media,
            );
            if (input.live !== undefined) {
                const fallback = LIVE_ARTIFACT_FALLBACK;
                if (
                    input.type !== "html" ||
                    files.length !== 1 ||
                    entry.sha256 !== createHash("sha256").update(fallback).digest("hex") ||
                    normalizeArtifactUrl(input.live.url) !== input.live.url
                ) {
                    throw new ArtifactInputError(
                        "A live artifact must be HTML with its generated fallback entry and normalized URL.",
                    );
                }
            }
            const background = input.background?.toLowerCase();
            const display = input.display;
            // A Gen UI document's fallback is its text wherever it is not drawn, the Feed included.
            const summary =
                input.summary == null
                    ? input.summary === undefined && document !== undefined
                        ? genUiFallbackSummary(document)
                        : undefined
                    : normalizeArtifactSummary(input.summary);
            const cover = await this.#resolveCover(
                input.type,
                input.live !== undefined,
                files,
                input.cover === undefined
                    ? coversByDefault(input.type)
                        ? { kind: "default" }
                        : { kind: "none" }
                    : input.cover === null
                      ? { kind: "none" }
                      : { kind: "named", path: input.cover, carried: false },
                [],
            );
            const now = Date.now();
            const artifact: ArtifactRecord = {
                id: input.id ?? createId(),
                type: input.type,
                title: input.title,
                status: "active",
                latestVersion: 1,
                latestMajor: 1,
                latestMinor: 0,
                entry,
                fileCount: files.length,
                size: totalSize(files),
                ...(background === undefined ? {} : { background }),
                ...(display === undefined ? {} : { display }),
                ...(cover.cover === undefined ? {} : { cover: cover.cover }),
                ...(summary === undefined ? {} : { summary }),
                ...(input.live === undefined ? {} : { live: input.live }),
                ...(image === undefined ? {} : { image: { thumbhash: image.thumbhash } }),
                ...(input.source === undefined ? {} : { source: input.source }),
                createdBy: input.author,
                createdAt: now,
                updatedBy: input.author,
                ...(input.source === undefined ? {} : { updatedSource: input.source }),
                updatedAt: now,
                revision: 1,
            };
            const version: ArtifactVersion = {
                artifactId: artifact.id,
                number: 1,
                major: 1,
                minor: 0,
                title: input.title,
                entry,
                files,
                ...(background === undefined ? {} : { background }),
                ...(display === undefined ? {} : { display }),
                ...cover,
                ...(summary === undefined ? {} : { summary }),
                ...(input.live === undefined ? {} : { live: input.live }),
                createdBy: input.author,
                ...(input.source === undefined ? {} : { source: input.source }),
                createdAt: now,
            };
            await insertArtifact(txCtx, artifact, version);
            if (image !== undefined) await insertArtifactImage(txCtx, artifact.id, image);
            await this.#publish(txCtx, {
                eventId: globalThis.crypto.randomUUID(),
                at: now,
                type: "artifact_created",
                artifact,
                version,
            });
            return { artifact: structuredClone(artifact), created: true };
        });
    }

    /**
     * Create a todo list, rich document, or calendar. Its one version holds the daemon's inert
     * entry; its content starts empty, or for a rich document from `text`, and is stored beside
     * the catalog by whoever listens to the creation, in the same transaction. An existing
     * artifact with the requested ID is returned unchanged.
     */
    async createCollaborative(
        ctx: Context,
        input: CreateCollaborativeArtifactInput,
    ): Promise<ArtifactCreation> {
        if (!Value.Check(createCollaborativeArtifactInputSchema, input)) {
            throw new ArtifactInputError(
                "The artifact creation request is invalid. Check its title, type, and text.",
            );
        }
        if (input.text !== undefined && input.type !== "rich_document") {
            throw new ArtifactInputError("Only a rich document starts from text.");
        }
        const image = input.image === undefined ? undefined : await artifactImage(input.image.data);
        const entry = await this.#collaborativeFile();
        return await ctx.inTx(async (txCtx) => {
            if (input.id !== undefined) {
                const existing = await queryArtifact(txCtx, input.id);
                if (existing !== undefined) {
                    return { artifact: structuredClone(existing), created: false };
                }
            }
            const summary =
                input.summary == null ? undefined : normalizeArtifactSummary(input.summary);
            const now = Date.now();
            const { artifact, version } = collaborativeRecords({
                id: input.id ?? createId(),
                type: input.type,
                title: input.title,
                entry,
                ...(summary === undefined ? {} : { summary }),
                ...(image === undefined ? {} : { image }),
                author: input.author,
                ...(input.source === undefined ? {} : { source: input.source }),
                at: now,
            });
            await insertArtifact(txCtx, artifact, version);
            if (image !== undefined) await insertArtifactImage(txCtx, artifact.id, image);
            await this.#publish(txCtx, {
                eventId: globalThis.crypto.randomUUID(),
                at: now,
                type: "artifact_created",
                artifact,
                version,
                ...(input.text === undefined || input.text === ""
                    ? {}
                    : { initialText: input.text }),
                ...(input.mutationId === undefined ? {} : { mutationId: input.mutationId }),
            });
            return { artifact: structuredClone(artifact), created: true };
        });
    }

    /**
     * Make a todo list, document, or calendar an earlier daemon kept as a Surface an artifact
     * with the same ID, inside the caller's transaction. Its content stays where it is. Only
     * `artifact_imported` reaches listeners, which the API never announces, and an ID that
     * already names an artifact is left alone, so a move that stopped halfway finishes when it
     * runs again. Returns whether it made the artifact.
     */
    async importCollaborative(
        ctx: Context,
        input: ImportCollaborativeArtifactInput,
    ): Promise<boolean> {
        if (!Value.Check(importCollaborativeArtifactInputSchema, input)) {
            throw new ArtifactInputError("The Surface to move into the catalog is invalid.");
        }
        const entry = await this.#collaborativeFile();
        return await ctx.inTx(async (txCtx) => {
            if ((await queryArtifact(txCtx, input.id)) !== undefined) return false;
            const { artifact, version } = collaborativeRecords({
                id: input.id,
                type: input.type,
                title: input.title,
                entry,
                ...(input.image === undefined ? {} : { image: input.image }),
                author: input.author,
                at: input.createdAt,
            });
            await insertArtifact(txCtx, artifact, version);
            if (input.image !== undefined)
                await insertArtifactImage(txCtx, artifact.id, input.image);
            await this.#publish(txCtx, {
                eventId: globalThis.crypto.randomUUID(),
                at: Date.now(),
                type: "artifact_imported",
                artifact,
            });
            return true;
        });
    }

    /**
     * Date a todo list, document, or calendar just imported from a Surface by when that Surface
     * was really made, for a module that kept a record of it. Only an earlier time, for an
     * artifact nobody has changed since the import, moves it.
     */
    async backdateImported(ctx: Context, artifactId: string, createdAt: number): Promise<void> {
        await ctx.inTx(async (txCtx) => {
            const artifact = await queryArtifact(txCtx, artifactId);
            if (
                artifact === undefined ||
                !isCollaborativeArtifactType(artifact.type) ||
                !Value.Check(artifactTimestampSchema, createdAt) ||
                createdAt >= artifact.createdAt
            )
                return;
            await updateArtifactCreatedAt(txCtx, artifactId, createdAt);
        });
    }

    /** An artifact's picture, normalized as stored; undefined when it has none or is deleted. */
    async image(ctx: Context, artifactId: string): Promise<ArtifactImageAsset | undefined> {
        return await ctx.inTx(async (txCtx) => {
            const artifact = await queryArtifact(txCtx, artifactId);
            if (artifact === undefined || artifact.status === "deleted") return undefined;
            return await queryArtifactImage(txCtx, artifactId);
        });
    }

    /**
     * Set or remove an artifact's picture. It belongs to no version, so only the revision moves:
     * the latest version, who changed the artifact last, and when stay as they are. A picture
     * whose normalized bytes equal the stored one, or removing none, changes nothing.
     */
    async changeImage(ctx: Context, input: ChangeArtifactImageInput): Promise<ArtifactRecord> {
        if (!Value.Check(changeArtifactImageInputSchema, input)) {
            throw new ArtifactInputError("The artifact picture change is invalid.");
        }
        const image = input.image === null ? null : await artifactImage(input.image.data);
        return await ctx.inTx(async (txCtx) => {
            const current = await this.#required(txCtx, input.artifactId);
            if (current.status === "deleted") {
                throw new ArtifactConflictError(
                    "The artifact was deleted, so it cannot change.",
                    current,
                );
            }
            this.#assertRevision(current, input.expectedRevision);
            const stored = await queryArtifactImage(txCtx, current.id);
            if (image === null ? stored === undefined : stored?.etag === image.etag) return current;
            const next: ArtifactRecord = { ...current, revision: current.revision + 1 };
            delete next.image;
            if (image !== null) next.image = { thumbhash: image.thumbhash };
            await updateArtifactImage(txCtx, next, current.revision, image);
            await this.#publish(txCtx, {
                eventId: globalThis.crypto.randomUUID(),
                at: Date.now(),
                type: "artifact_image_updated",
                artifact: next,
                previousArtifact: current,
            });
            return structuredClone(next);
        });
    }

    /**
     * Make a new version from the latest one's files, or from none with `replaceAll`: `files`
     * adds or replaces paths and `remove` takes paths out, so unchanged files carry over without
     * being sent again. An omitted title, background, or display keeps the current one, and a
     * `null` background or display clears it. A version already made under the same `operationId`
     * is not made again.
     */
    async update(ctx: Context, input: UpdateArtifactInput): Promise<ArtifactRecord> {
        if (!Value.Check(updateArtifactInputSchema, input)) {
            throw new ArtifactInputError(
                "The artifact update is invalid. Check its title and file paths.",
            );
        }
        if (
            input.title === undefined &&
            input.background === undefined &&
            input.display === undefined &&
            input.cover === undefined &&
            input.summary === undefined &&
            input.files === undefined &&
            input.remove === undefined &&
            input.replaceAll === undefined &&
            input.major === undefined &&
            input.url === undefined
        ) {
            throw new ArtifactInputError(
                "Change the title, the background, the display, the cover, the summary, the URL, or the files, or make a major version.",
            );
        }
        const url = input.url === undefined ? undefined : normalizeArtifactUrl(input.url);
        const { media, type, files: candidates } = await this.#measureUpdateMedia(ctx, input);
        refuseGenUiDerivedPaths(type, input.files ?? [], input.remove);
        const render = await this.#stageGenUiRender(ctx, type, candidates, media);
        return await ctx.inTx(async (txCtx) => {
            const current = await this.#required(txCtx, input.artifactId);
            if (
                input.operationId !== undefined &&
                (await queryArtifactVersionForOperation(txCtx, current.id, input.operationId)) !==
                    undefined
            ) {
                return current;
            }
            if (current.status === "deleted") {
                throw new ArtifactConflictError(
                    "The artifact was deleted, so it cannot change.",
                    current,
                );
            }
            this.#assertRevision(current, input.expectedRevision);
            const collaborative = isCollaborativeArtifactType(current.type);
            if (
                (current.live !== undefined || collaborative) &&
                (input.files !== undefined ||
                    input.remove !== undefined ||
                    input.replaceAll !== undefined)
            ) {
                requireFileArtifact(current);
            }
            if (collaborative && typeof input.cover === "string") {
                throw new ArtifactInputError(
                    `A ${ARTIFACT_TYPE_RULES[current.type].label} holds no file a cover could be.`,
                );
            }
            if (url !== undefined && current.live === undefined) {
                throw new ArtifactInputError(
                    "This artifact contains files. Create a new HTML artifact with a URL instead.",
                );
            }
            if (
                (current.live !== undefined || collaborative) &&
                input.major === undefined &&
                (url === undefined || url === current.live?.url) &&
                (input.title === undefined || input.title === current.title) &&
                (input.background === undefined ||
                    (input.background?.toLowerCase() ?? undefined) === current.background) &&
                (input.display === undefined || (input.display ?? undefined) === current.display) &&
                (input.cover === undefined || input.cover === null) &&
                (input.summary === undefined ||
                    (input.summary === null
                        ? undefined
                        : normalizeArtifactSummary(input.summary)) === current.summary)
            ) {
                return current;
            }
            if (input.major !== undefined) {
                if (input.major !== current.latestMajor + 1) {
                    throw new ArtifactInputError(
                        `The next major version is ${String(current.latestMajor + 1)}: it is at ${String(current.latestMajor)}.${String(current.latestMinor)} now.`,
                    );
                }
                if (current.latestMinor === 0) {
                    throw new ArtifactInputError(
                        `Version ${String(current.latestMajor)}.0 is already a major version; change something before making the next one.`,
                    );
                }
            }
            const latest = await queryArtifactVersion(txCtx, current.id, current.latestVersion);
            if (latest === undefined) throw new Error("Artifact storage lost the latest version.");
            const kept = new Map(
                input.replaceAll === true ? [] : latest.files.map((file) => [file.path, file]),
            );
            const written = new Set((input.files ?? []).map((placement) => placement.path));
            for (const path of input.remove ?? []) {
                if (written.has(path)) {
                    throw new ArtifactInputError(`"${path}" cannot be both written and removed.`);
                }
                if (!kept.delete(path)) {
                    throw new ArtifactInputError(`The artifact has no file at "${path}".`);
                }
            }
            const { files, entry, document } = await this.#placeFiles(
                txCtx,
                current.type,
                [...kept.values()],
                [...(input.files ?? []), ...(render === undefined ? [] : [render])],
                media,
            );
            const now = Math.max(Date.now(), current.updatedAt + 1);
            const title = input.title ?? current.title;
            const background =
                input.background === undefined
                    ? current.background
                    : (input.background?.toLowerCase() ?? undefined);
            const display =
                input.display === undefined ? current.display : (input.display ?? undefined);
            const summary =
                input.summary === undefined
                    ? await this.#keptSummary(current, document)
                    : input.summary === null
                      ? undefined
                      : normalizeArtifactSummary(input.summary);
            const cover = await this.#resolveCover(
                current.type,
                current.live !== undefined,
                files,
                input.cover === null
                    ? { kind: "none" }
                    : input.cover !== undefined
                      ? { kind: "named", path: input.cover, carried: false }
                      : latest.coverDefault === true
                        ? { kind: "default" }
                        : latest.cover === undefined
                          ? { kind: "none" }
                          : { kind: "named", path: latest.cover.path, carried: true },
                latest.cover === undefined ? [] : [{ cover: latest.cover, files: latest.files }],
            );
            const live =
                current.live === undefined
                    ? undefined
                    : { ...current.live, url: url ?? current.live.url };
            const next: ArtifactRecord = {
                ...current,
                title,
                entry,
                fileCount: files.length,
                size: totalSize(files),
                latestVersion: current.latestVersion + 1,
                latestMajor: input.major ?? current.latestMajor,
                latestMinor: input.major === undefined ? current.latestMinor + 1 : 0,
                updatedBy: input.author,
                updatedAt: now,
                revision: current.revision + 1,
                ...(live === undefined ? {} : { live }),
            };
            delete next.updatedSource;
            if (input.source !== undefined) next.updatedSource = input.source;
            delete next.background;
            if (background !== undefined) next.background = background;
            delete next.display;
            if (display !== undefined) next.display = display;
            delete next.cover;
            if (cover.cover !== undefined) next.cover = cover.cover;
            delete next.summary;
            if (summary !== undefined) next.summary = summary;
            const version: ArtifactVersion = {
                artifactId: current.id,
                number: next.latestVersion,
                major: next.latestMajor,
                minor: next.latestMinor,
                title,
                entry,
                files,
                ...(background === undefined ? {} : { background }),
                ...(display === undefined ? {} : { display }),
                ...cover,
                ...(summary === undefined ? {} : { summary }),
                ...(live === undefined ? {} : { live }),
                createdBy: input.author,
                ...(input.source === undefined ? {} : { source: input.source }),
                createdAt: now,
            };
            await insertArtifactVersion(txCtx, next, version, current.revision, input.operationId);
            await this.#publish(txCtx, {
                eventId: globalThis.crypto.randomUUID(),
                at: now,
                type: "artifact_updated",
                artifact: next,
                previousArtifact: current,
                version,
            });
            return structuredClone(next);
        });
    }

    /**
     * Leave a tombstone. The record stays readable, the versions and files stop being served, and
     * the stored content stays on disk. Deleting a tombstone again changes nothing.
     */
    async delete(ctx: Context, input: DeleteArtifactInput): Promise<ArtifactRecord> {
        if (!Value.Check(deleteArtifactInputSchema, input)) {
            throw new ArtifactInputError("The artifact deletion is invalid.");
        }
        return await ctx.inTx(async (txCtx) => {
            const current = await this.#required(txCtx, input.artifactId);
            if (current.status === "deleted") return current;
            this.#assertRevision(current, input.expectedRevision);
            const now = Math.max(Date.now(), current.updatedAt + 1);
            const next: ArtifactRecord = {
                ...current,
                status: "deleted",
                deletedBy: input.author,
                deletedAt: now,
                updatedBy: input.author,
                updatedAt: now,
                revision: current.revision + 1,
            };
            delete next.updatedSource;
            delete next.deletedSource;
            if (input.source !== undefined) {
                next.updatedSource = input.source;
                next.deletedSource = input.source;
            }
            await updateArtifactDeleted(txCtx, next, current.revision);
            await this.#publish(txCtx, {
                eventId: globalThis.crypto.randomUUID(),
                at: now,
                type: "artifact_deleted",
                artifact: next,
                previousArtifact: current,
            });
            return structuredClone(next);
        });
    }

    /**
     * Whether a version keyed by `operationId` was already made, and the artifact as it is now if
     * so: a tool call repeated after a restart answers with that instead of changing anything.
     */
    async madeByOperation(
        ctx: Context,
        artifactId: string,
        operationId: string,
    ): Promise<ArtifactRecord | undefined> {
        return await ctx.inTx(async (txCtx) => {
            const current = await queryArtifact(txCtx, artifactId);
            if (current === undefined) return undefined;
            const made = await queryArtifactVersionForOperation(txCtx, artifactId, operationId);
            return made === undefined ? undefined : structuredClone(current);
        });
    }

    /**
     * One file of an active artifact's latest version as UTF-8 text, with the artifact as it was
     * read, so a change made from the text can name the revision it started at.
     */
    async readText(
        ctx: Context,
        artifactId: string,
        path: string,
    ): Promise<{
        readonly artifact: ArtifactRecord;
        readonly file: ArtifactFile;
        readonly text: string;
    }> {
        const artifact = await this.#requiredActiveOutsideTx(ctx, artifactId);
        const stored = await this.storedFile(ctx, artifactId, artifact.latestVersion, path);
        if (stored.file.size > MAX_ARTIFACT_TEXT_BYTES) {
            throw new ArtifactInputError(
                `${JSON.stringify(path)} is larger than the ${formatBytes(MAX_ARTIFACT_TEXT_BYTES)} a text file may be to edit.`,
            );
        }
        const read = await this.readFile(ctx, artifactId, artifact.latestVersion, path, {
            maxBytes: stored.file.size,
        });
        let text: string;
        try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
        } catch {
            throw new ArtifactInputError(
                `${JSON.stringify(path)} is not UTF-8 text, so it cannot be edited as text. Replace it with update_artifact's files.`,
            );
        }
        return { artifact, file: read.file, text };
    }

    /**
     * Turn what one tool call changed in an artifact's files into its next version, made by the
     * agent where it works and keyed by `operationId`, so a call repeated after a restart makes
     * nothing twice. A version someone made while the call ran refuses the change, rather than
     * letting text edited against the older files undo it. A file written exactly as it already
     * is changes nothing, and a call that changes nothing makes no version.
     */
    async commitFileChanges(
        ctx: Context,
        changes: ArtifactFileChanges,
    ): Promise<{ readonly artifact: ArtifactRecord; readonly changed: boolean }> {
        const done = await this.madeByOperation(ctx, changes.artifactId, changes.operationId);
        if (done !== undefined) return { artifact: done, changed: true };
        const current = await this.#requiredActiveOutsideTx(ctx, changes.artifactId);
        requireFileArtifact(current);
        if (
            changes.expectedRevision !== undefined &&
            current.revision !== changes.expectedRevision
        ) {
            throw new ArtifactConflictError(
                `Artifact ${current.id} changed while this call ran, so it was not changed. Read it again and repeat the change.`,
                current,
            );
        }
        const latest = await this.getVersion(ctx, current.id, current.latestVersion);
        const stored = new Map(latest.files.map((file) => [file.path, file.sha256]));
        const writes = [...changes.writes].filter(
            ([path, bytes]) =>
                stored.get(path) !== createHash("sha256").update(bytes).digest("hex"),
        );
        if (writes.length === 0 && changes.removes.length === 0) {
            return { artifact: current, changed: false };
        }
        await this.assertAgentVersionBudget(ctx, changes.agentId, current.id);
        const files: ArtifactPlacement[] = [];
        for (const [path, bytes] of writes) {
            if (bytes.byteLength === 0) {
                throw new ArtifactInputError(
                    `${JSON.stringify(path)} would be empty; every file of an artifact holds at least one byte.`,
                );
            }
            files.push({ path, uploadId: (await this.stageUpload(ctx, bytes)).id });
        }
        const actor = await this.actorFor(ctx, changes.agentId);
        const artifact = await this.update(ctx, {
            artifactId: current.id,
            expectedRevision: current.revision,
            operationId: changes.operationId,
            ...(files.length === 0 ? {} : { files }),
            ...(changes.removes.length === 0 ? {} : { remove: [...changes.removes] }),
            author: actor.author,
            source: actor.source,
        });
        return { artifact, changed: true };
    }

    /**
     * Refuse another version from an agent that already made
     * `MAX_AGENT_ARTIFACT_VERSIONS_PER_HOUR` of this artifact in the last hour, so a model stuck
     * repeating an edit cannot bury the artifact's history.
     */
    async assertAgentVersionBudget(
        ctx: Context,
        agentId: string,
        artifactId: string,
    ): Promise<void> {
        const recent = await queryRecentAgentVersionCount(
            ctx,
            artifactId,
            agentId,
            Date.now() - 60 * 60 * 1000,
        );
        if (recent >= MAX_AGENT_ARTIFACT_VERSIONS_PER_HOUR) {
            throw new ArtifactInputError(
                `You made ${String(recent)} versions of artifact ${artifactId} in the last hour. Make your remaining changes in fewer calls, such as one Write of the whole file or one patch, or publish files you built with update_artifact.`,
            );
        }
    }

    /**
     * The author and source an agent's change is recorded with. Starting at the agent and
     * following its parents, the first agent that is a bot's or a task's, or that belongs to a
     * workspace or a project root, decides the place; the conversation stays the acting agent.
     */
    async actorFor(ctx: Context, agentId: string): Promise<ArtifactActor> {
        const agents = this.#requireAgents();
        let current = agentId;
        for (let depth = 0; depth < 64; depth += 1) {
            const bot = await this.#bots.forAgent(ctx, current);
            if (bot !== undefined) {
                return {
                    author: { kind: "agent", agentId, botId: bot.id },
                    source: { kind: "bot", botId: bot.id, agentId },
                };
            }
            const task = await this.#tasks.forAgent(ctx, current);
            if (task !== undefined) {
                return {
                    author: { kind: "agent", agentId },
                    source: { kind: "task", taskId: task.id, agentId },
                };
            }
            const place = await this.#placeOf(ctx, current, agentId);
            if (place !== undefined) return { author: { kind: "agent", agentId }, source: place };
            const parent = await agents.parentOf(ctx, current);
            if (parent === null) break;
            current = parent;
        }
        return { author: { kind: "agent", agentId }, source: { kind: "agent", agentId } };
    }

    /**
     * A source a person names, checked against what exists. A workspace's project is filled in
     * from the workspace.
     */
    async resolveSource(ctx: Context, input: ArtifactSourceInput): Promise<ArtifactSource> {
        if (!Value.Check(artifactSourceInputSchema, input)) {
            throw new ArtifactInputError("The artifact source is invalid.");
        }
        if (
            input.agentId !== undefined &&
            (await this.#requireAgents().config(ctx, input.agentId)) === undefined
        ) {
            throw new ArtifactInputError("The source names an agent that does not exist.");
        }
        switch (input.kind) {
            case "bot":
                if ((await this.#bots.get(ctx, input.botId)) === undefined) {
                    throw new ArtifactInputError("The source names a bot that does not exist.");
                }
                return structuredClone(input);
            case "task":
                if ((await this.#tasks.get(ctx, input.taskId)) === undefined) {
                    throw new ArtifactInputError("The source names a task that does not exist.");
                }
                return structuredClone(input);
            case "project":
                if ((await this.#projects.get(ctx, input.projectId)) === undefined) {
                    throw new ArtifactInputError("The source names a project that does not exist.");
                }
                return structuredClone(input);
            case "workspace": {
                const workspace = this.#workspacesEnabled
                    ? await this.#workspaces.get(ctx, input.workspaceId)
                    : undefined;
                if (workspace === undefined) {
                    throw new ArtifactInputError(
                        "The source names a workspace that does not exist.",
                    );
                }
                if (input.projectId !== undefined && input.projectId !== workspace.projectRef) {
                    throw new ArtifactInputError("The workspace belongs to a different project.");
                }
                return {
                    kind: "workspace",
                    workspaceId: input.workspaceId,
                    projectId: workspace.projectRef,
                    ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
                };
            }
            case "agent":
                return structuredClone(input);
        }
    }

    get #workspacesEnabled(): boolean {
        return this.#config.configuration.values.features.workspaces;
    }

    /** The project or workspace one agent belongs to, as a source naming the acting agent. */
    async #placeOf(
        ctx: Context,
        agentId: string,
        actingAgentId: string,
    ): Promise<ArtifactSource | undefined> {
        const workspaceId = this.#workspacesEnabled
            ? await this.#workspaces.workspaceForAgent(ctx, agentId)
            : undefined;
        if (workspaceId !== undefined) {
            // A project's ID is its root workspace's ID, so the root reads as the project.
            if ((await this.#projects.get(ctx, workspaceId)) !== undefined) {
                return { kind: "project", projectId: workspaceId, agentId: actingAgentId };
            }
            const workspace = await this.#workspaces.get(ctx, workspaceId);
            if (workspace !== undefined) {
                return {
                    kind: "workspace",
                    workspaceId,
                    projectId: workspace.projectRef,
                    agentId: actingAgentId,
                };
            }
        }
        const project = await this.#projects.projectForAgent(ctx, agentId);
        if (project !== undefined) {
            return { kind: "project", projectId: project.id, agentId: actingAgentId };
        }
        return undefined;
    }

    /**
     * A new version's cover. A named cover must be one of the version's files and pass the cover
     * rules, or the version is refused; a cover carried over from the latest version is checked
     * again, since its file may have been replaced or removed. The type's default — an image's own
     * file or a series' first one — is kept only when it passes, and otherwise leaves the version
     * without a cover. A live artifact holds no files a cover could be.
     */
    async #resolveCover(
        type: ArtifactType,
        live: boolean,
        files: readonly ArtifactFile[],
        choice: CoverChoice,
        previous: readonly {
            readonly cover: ArtifactCover;
            readonly files: readonly ArtifactFile[];
        }[],
    ): Promise<{ readonly cover?: ArtifactCover; readonly coverDefault?: true }> {
        if (choice.kind === "none") return {};
        if (live) {
            if (choice.kind === "default") return {};
            throw new ArtifactInputError(
                "A live-URL artifact holds no files, so it cannot have a cover. Give it a summary instead, or publish the page's files as an html artifact with a cover.",
            );
        }
        const path = choice.kind === "default" ? files[0]?.path : choice.path;
        const file = files.find((candidate) => candidate.path === path);
        if (file === undefined) {
            if (choice.kind === "default") return { coverDefault: true };
            throw new ArtifactInputError(
                choice.carried
                    ? `The cover ${JSON.stringify(path)} would no longer be in the artifact. Name another file as its cover, or remove the cover with cover: null.`
                    : `The artifact has no file at ${JSON.stringify(path)} to use as its cover. Add the image to the files, then name its path.`,
            );
        }
        // The same bytes at the same path measure the same, so an unchanged cover is not decoded
        // again for every version.
        const known = previous.find(
            (entry) =>
                entry.cover.path === file.path &&
                entry.files.some(
                    (candidate) => candidate.path === file.path && candidate.sha256 === file.sha256,
                ),
        );
        // The preview is the file's own, so it is taken from the file however the cover was
        // measured: a cover measured before previews existed gains the one the file has now.
        const checked =
            known === undefined
                ? await measureArtifactCover(file, this.#config.artifactContentPath(file.sha256))
                : { cover: { ...known.cover, mimeType: file.mimeType } };
        const measured =
            "cover" in checked
                ? {
                      cover: {
                          ...withoutPreview(checked.cover),
                          ...(file.preview === undefined ? {} : { preview: file.preview }),
                      },
                  }
                : checked;
        if (choice.kind === "default") {
            return "cover" in measured
                ? { cover: measured.cover, coverDefault: true }
                : { coverDefault: true };
        }
        if ("problem" in measured) {
            throw new ArtifactInputError(`That cover cannot be used: ${measured.problem}`);
        }
        return { cover: measured.cover };
    }

    /**
     * Measure, before an update's transaction, the files its version will show: the latest
     * version's and the placed ones. What it reads here is only a guess at what the transaction
     * will see, so a change that races it may leave a file unmeasured, never wrong.
     */
    /**
     * What an update's version would hold, before its transaction: the latest files kept, less
     * those removed, with the staged ones placed over them, and their measurements.
     */
    async #measureUpdateMedia(
        ctx: Context,
        input: UpdateArtifactInput,
    ): Promise<{
        readonly media: ReadonlyMap<string, ArtifactFileMedia>;
        readonly type: ArtifactType | undefined;
        readonly files: readonly ArtifactFile[];
    }> {
        const current = await queryArtifact(ctx, input.artifactId);
        if (current === undefined || current.status === "deleted" || current.live !== undefined) {
            return { media: new Map(), type: current?.type, files: [] };
        }
        const latest = await queryArtifactVersion(ctx, current.id, current.latestVersion);
        const removed = new Set(input.remove ?? []);
        const byPath = new Map(
            (input.replaceAll === true ? [] : (latest?.files ?? []))
                .filter((file) => !removed.has(file.path))
                .map((file) => [file.path, file]),
        );
        for (const file of await this.#placedFiles(ctx, input.files ?? [])) {
            byPath.set(file.path, file);
        }
        const files = [...byPath.values()];
        const coverPath =
            input.cover === null
                ? undefined
                : (input.cover ??
                  (latest?.coverDefault === true ? undefined : latest?.cover?.path));
        return {
            media: await this.#measureMedia(ctx, current.type, files, coverPath),
            type: current.type,
            files,
        };
    }

    /**
     * Compile a gen_ui version's document before its transaction and stage the render document
     * as an upload placed with the version's own files. Nothing is staged when the version keeps
     * the render document it already has, or has no entry for `#placeFiles` to refuse it over.
     * The transaction compiles again and refuses a render document that no longer matches.
     */
    async #stageGenUiRender(
        ctx: Context,
        type: ArtifactType | undefined,
        candidates: readonly ArtifactFile[],
        media: ReadonlyMap<string, ArtifactFileMedia>,
    ): Promise<ArtifactPlacement | undefined> {
        if (type !== "gen_ui") return undefined;
        const files = candidates.map((file) => ({ ...file, ...media.get(mediaKey(file)) }));
        const entryPath = ARTIFACT_TYPE_RULES.gen_ui.entry!.path;
        const entry = files.find((file) => file.path === entryPath);
        if (entry === undefined) return undefined;
        const document = await readGenUiEntry(
            this.#config.artifactContentPath(entry.sha256),
            entry.path,
        );
        const render = compileGenUiEntry(document, files, entry.path);
        const kept = files.find((file) => file.path === GEN_UI_RENDER_PATH);
        if (kept?.sha256 === createHash("sha256").update(render).digest("hex")) return undefined;
        return { path: GEN_UI_RENDER_PATH, uploadId: (await this.stageText(ctx, render)).id };
    }

    /** The files staged uploads would become at their paths, for the uploads still there. */
    async #placedFiles(
        ctx: Context,
        placements: readonly ArtifactPlacement[],
    ): Promise<ArtifactFile[]> {
        const files: ArtifactFile[] = [];
        for (const placement of placements) {
            const staged = await this.uploadContent(ctx, placement.uploadId);
            if (staged === undefined) continue;
            files.push({
                path: placement.path,
                mimeType: artifactMimeTypeForPath(placement.path),
                size: staged.upload.size,
                sha256: staged.upload.sha256,
            });
        }
        return files;
    }

    /**
     * What a version shows of its pictures and video, measured once per digest and media type:
     * every picture of an image or image series, the cover whatever the type, and a video
     * artifact's video. A file a kept version already measured keeps what it has; one whose bytes
     * an earlier version measured reuses that, as long as its preview is still stored. This runs
     * before the version's transaction, because a video's tools may take seconds, and it never
     * fails: whatever cannot be measured is left out.
     */
    async #measureMedia(
        ctx: Context,
        type: ArtifactType,
        files: readonly ArtifactFile[],
        coverPath: string | undefined,
    ): Promise<Map<string, ArtifactFileMedia>> {
        const media = new Map<string, ArtifactFileMedia>();
        for (const file of files) {
            const kind = mediaKindOf(type, file, coverPath);
            const key = mediaKey(file);
            if (kind === undefined || media.has(key) || hasMedia(file)) continue;
            const previewPath = this.#config.artifactPreviewPath(file.sha256);
            const known = await queryArtifactMediaForContent(ctx, file.sha256, file.mimeType);
            if (
                known !== undefined &&
                (known.preview === undefined || (await artifactFileExists(previewPath)))
            ) {
                media.set(key, known);
                continue;
            }
            const measured = await measureArtifactMedia(
                file,
                kind,
                this.#config.artifactContentPath(file.sha256),
                previewPath,
            );
            if (hasMedia(measured)) media.set(key, measured);
        }
        return media;
    }

    /**
     * A version's files: the kept ones with staged uploads placed over them, checked against the
     * type's rules, in path order. The uploads are used up in the caller's transaction, and only
     * once everything checks out. Every upload must exist, be received, be unexpired, and still
     * have its content stored.
     */
    async #placeFiles(
        ctx: Context,
        type: ArtifactType,
        kept: readonly ArtifactFile[],
        placements: readonly ArtifactPlacement[],
        media: ReadonlyMap<string, ArtifactFileMedia>,
    ): Promise<{
        readonly files: ArtifactFile[];
        readonly entry: ArtifactFile;
        readonly document?: GenUiDocument;
    }> {
        if (new Set(placements.map((placement) => placement.path)).size !== placements.length) {
            throw new ArtifactInputError("Each path can be written only once per version.");
        }
        if (new Set(placements.map((placement) => placement.uploadId)).size !== placements.length) {
            throw new ArtifactInputError("Each upload can be placed only once.");
        }
        const byPath = new Map(kept.map((file) => [file.path, file]));
        const notUtf8 = new Set<string>();
        const now = Date.now();
        for (const placement of placements) {
            const upload = (await queryArtifactUpload(ctx, placement.uploadId))?.received;
            if (upload === undefined || upload.expiresAt <= now) {
                throw new ArtifactNotFoundError(
                    `The upload for "${placement.path}" was not found. It may have expired or been used already; upload the file again.`,
                );
            }
            if (!(await artifactFileExists(this.#config.artifactContentPath(upload.sha256)))) {
                throw new ArtifactNotFoundError(
                    `The content uploaded for "${placement.path}" is missing; upload the file again.`,
                );
            }
            if (!upload.utf8) notUtf8.add(placement.path);
            byPath.set(placement.path, {
                path: placement.path,
                mimeType: artifactMimeTypeForPath(placement.path),
                size: upload.size,
                sha256: upload.sha256,
            });
        }
        const files = [...byPath.values()]
            .map((file) => {
                const measured = media.get(mediaKey(file));
                return measured === undefined ? file : { ...file, ...measured };
            })
            .sort((left, right) => compareArtifactPaths(left.path, right.path));
        const entry = checkArtifactFiles(type, files, notUtf8);
        const document =
            type === "gen_ui"
                ? await readGenUiEntry(this.#config.artifactContentPath(entry.sha256), entry.path)
                : undefined;
        if (document !== undefined) {
            const render = compileGenUiEntry(document, files, entry.path);
            const stored = files.find((file) => file.path === GEN_UI_RENDER_PATH);
            if (stored?.sha256 !== createHash("sha256").update(render).digest("hex")) {
                throw new ArtifactInputError(
                    "The artifact's files changed while its Gen UI document was compiled; repeat the change.",
                );
            }
        }
        for (const placement of placements) {
            await deleteArtifactUpload(ctx, placement.uploadId);
            await this.#durableFunctions.cancel(ctx, uploadOperationId(placement.uploadId));
        }
        return { files, entry, ...(document === undefined ? {} : { document }) };
    }

    /**
     * The summary a version keeps when its change names none. A Gen UI document's summary follows
     * its fallback, unless someone wrote a summary of their own.
     */
    async #keptSummary(
        current: ArtifactRecord,
        document: GenUiDocument | undefined,
    ): Promise<string | undefined> {
        if (document === undefined) return current.summary;
        if (current.summary !== undefined) {
            const previous = await readGenUiEntry(
                this.#config.artifactContentPath(current.entry.sha256),
                current.entry.path,
            ).catch(() => undefined);
            if (previous === undefined || genUiFallbackSummary(previous) !== current.summary) {
                return current.summary;
            }
        }
        return genUiFallbackSummary(document);
    }

    /**
     * Remove one upload and its bytes unless something still holds them. This runs in one
     * transaction, so a creation using the same content either commits first and keeps it, or
     * finds it gone.
     */
    async #removeUpload(ctx: Context, uploadId: string): Promise<void> {
        await ctx.inTx(async (txCtx) => {
            const upload = await queryArtifactUpload(txCtx, uploadId);
            if (upload === undefined) return;
            await deleteArtifactUpload(txCtx, uploadId);
            await removeArtifactFile(this.#config.artifactUploadPath(uploadId));
            const received = upload.received;
            if (
                received !== undefined &&
                !(await queryArtifactContentInUse(txCtx, received.sha256, uploadId))
            ) {
                await removeArtifactFile(this.#config.artifactContentPath(received.sha256));
                await removeArtifactFile(this.#config.artifactPreviewPath(received.sha256));
            }
        });
    }

    /**
     * The inert entry every collaborative artifact's versions hold, stored once under its digest.
     * Content stored under a digest never changes, so writing it again is harmless.
     */
    #collaborativeFile(): Promise<ArtifactFile> {
        this.#collaborativeEntry ??= (async () => {
            const bytes = new TextEncoder().encode(COLLABORATIVE_ARTIFACT_FALLBACK);
            const sha256 = createHash("sha256").update(bytes).digest("hex");
            const contentPath = this.#config.artifactContentPath(sha256);
            if (!(await artifactFileExists(contentPath))) {
                await this.#ensureHome();
                const received = this.#config.artifactUploadPath(createId());
                await receiveArtifactContent(received, bytes, bytes.byteLength);
                await storeArtifactContent(received, contentPath);
            }
            return {
                path: "index.html",
                mimeType: artifactMimeTypeForPath("index.html"),
                size: bytes.byteLength,
                sha256,
            };
        })().catch((error: unknown) => {
            this.#collaborativeEntry = undefined;
            throw error;
        });
        return this.#collaborativeEntry;
    }

    #ensureHome(): Promise<void> {
        this.#home ??= ensurePrivateDirectory(this.#config.artifactsHome).catch(
            (error: unknown) => {
                this.#home = undefined;
                throw error;
            },
        );
        return this.#home;
    }

    async #required(ctx: Context, artifactId: string): Promise<ArtifactRecord> {
        const artifact = await queryArtifact(ctx, artifactId);
        if (artifact === undefined) throw new ArtifactNotFoundError();
        return artifact;
    }

    async #requiredActiveOutsideTx(ctx: Context, artifactId: string): Promise<ArtifactRecord> {
        const artifact = await this.get(ctx, artifactId);
        if (artifact === undefined) throw new ArtifactNotFoundError();
        if (artifact.status === "deleted") {
            throw new ArtifactNotFoundError("The artifact was deleted.");
        }
        return artifact;
    }

    async #requiredActive(ctx: Context, artifactId: string): Promise<ArtifactRecord> {
        const artifact = await this.#required(ctx, artifactId);
        if (artifact.status === "deleted") {
            throw new ArtifactNotFoundError("The artifact was deleted.");
        }
        return artifact;
    }

    #assertRevision(artifact: ArtifactRecord, expectedRevision: number | undefined): void {
        if (expectedRevision !== undefined && artifact.revision !== expectedRevision) {
            throw new ArtifactConflictError("The artifact has changed.", artifact);
        }
    }

    async #publish(ctx: Context, event: ArtifactEvent): Promise<void> {
        if (!Value.Check(artifactEventSchema, event)) {
            throw new Error("The artifact event is invalid.");
        }
        await this.#indexSearch(ctx, event.type === "artifact_deleted" ? null : event.artifact);
        const frozen = deepFreeze(structuredClone(event));
        afterCommit(ctx, async (eventCtx) => {
            for (const listener of [...this.#listeners]) {
                try {
                    await listener(eventCtx, frozen);
                } catch (error: unknown) {
                    eventCtx.log.error(
                        "An artifact subscriber failed.",
                        { eventId: frozen.eventId },
                        error,
                    );
                }
            }
        });
        for (const listener of [...this.#transactionalListeners]) await listener(ctx, frozen);
    }

    /**
     * Artifacts that are not deleted whose title holds every query word, best first, then those
     * whose summary or newest text does, with the line where a word first appears.
     */
    async search(ctx: Context, q: string, limit: number): Promise<SearchHit<"artifact">[]> {
        const words = searchQueryWords(q);
        if (words.length === 0) return [];
        const match = searchWordMatch(words);
        const hits: SearchHit<"artifact">[] = [];
        const seen = new Set<string>();
        for (const column of ["title", "text"] as const) {
            for (const found of await searchIndex.queryArtifactSearch(
                ctx,
                column,
                match,
                limit + 1,
            )) {
                if (hits.length > limit) return hits;
                if (seen.has(found.artifactId)) continue;
                const artifact = await queryArtifact(ctx, found.artifactId);
                if (artifact?.status !== "active") continue;
                seen.add(artifact.id);
                hits.push({
                    type: "artifact",
                    key: `artifact:${artifact.id}`,
                    artifactId: artifact.id,
                    title: artifact.title,
                    artifactType: artifact.type,
                    match: column === "title" ? "name" : "content",
                    snippet:
                        column === "title"
                            ? null
                            : searchLineAt(
                                  found.text,
                                  firstSearchWordIndex(found.text, words) ?? 0,
                              ).snippet.trim(),
                });
            }
        }
        return hits;
    }

    /** Keep an artifact's title, summary, and newest text searchable; null removes a deleted one. */
    async #indexSearch(ctx: Context, artifact: ArtifactRecord | null | undefined): Promise<void> {
        if (artifact === undefined) return;
        if (artifact === null || artifact.status !== "active") {
            if (artifact !== null) await searchIndex.indexArtifactSearch(ctx, artifact.id, null);
            return;
        }
        await searchIndex.indexArtifactSearch(ctx, artifact.id, {
            title: artifact.title,
            // The summary leads, so a match in it reads as a line of its own.
            text: [
                artifact.summary,
                await artifactSearchText(
                    artifact,
                    this.#config.artifactContentPath(artifact.entry.sha256),
                ),
            ]
                .filter((part) => part !== undefined && part.length > 0)
                .join("\n"),
        });
    }

    /** Index the artifacts made before search, a bounded batch per transaction. */
    async #backfillSearch(ctx: Context): Promise<void> {
        for (;;) {
            ctx.lifetime?.throwIfAborted();
            const more = await ctx.inTx(async (txCtx) => {
                const after = await searchIndex.queryArtifactSearchBackfill(txCtx);
                if (after === undefined) return false;
                const ids = await searchIndex.queryActiveArtifactIdsAfter(
                    txCtx,
                    after,
                    SEARCH_BACKFILL_BATCH,
                );
                for (const id of ids)
                    await this.#indexSearch(txCtx, await queryArtifact(txCtx, id));
                await searchIndex.updateArtifactSearchBackfill(
                    txCtx,
                    ids.length < SEARCH_BACKFILL_BATCH ? null : ids.at(-1)!,
                );
                return ids.length === SEARCH_BACKFILL_BATCH;
            });
            if (!more) return;
        }
    }

    #requireAgents(): AgentSystemRef {
        if (this.#agents === undefined) throw new Error("The artifacts module has not started.");
        return this.#agents;
    }
}

/** Which cover a new version asks for. */
type CoverChoice =
    | { readonly kind: "none" }
    | { readonly kind: "default" }
    | { readonly kind: "named"; readonly path: string; readonly carried: boolean };

/** A new collaborative artifact's catalog row and its one version, made at `at`. */
function collaborativeRecords(input: {
    readonly id: string;
    readonly type: ArtifactType;
    readonly title: string;
    readonly entry: ArtifactFile;
    readonly summary?: string;
    readonly image?: ArtifactImageAsset;
    readonly author: ArtifactAuthor;
    readonly source?: ArtifactSource;
    readonly at: number;
}): { artifact: ArtifactRecord; version: ArtifactVersion } {
    const { source, summary } = input;
    const artifact: ArtifactRecord = {
        id: input.id,
        type: input.type,
        title: input.title,
        status: "active",
        latestVersion: 1,
        latestMajor: 1,
        latestMinor: 0,
        entry: input.entry,
        fileCount: 1,
        size: input.entry.size,
        ...(summary === undefined ? {} : { summary }),
        ...(input.image === undefined ? {} : { image: { thumbhash: input.image.thumbhash } }),
        ...(source === undefined ? {} : { source }),
        createdBy: input.author,
        createdAt: input.at,
        updatedBy: input.author,
        ...(source === undefined ? {} : { updatedSource: source }),
        updatedAt: input.at,
        revision: 1,
    };
    const version: ArtifactVersion = {
        artifactId: input.id,
        number: 1,
        major: 1,
        minor: 0,
        title: input.title,
        entry: input.entry,
        files: [input.entry],
        ...(summary === undefined ? {} : { summary }),
        createdBy: input.author,
        ...(source === undefined ? {} : { source }),
        createdAt: input.at,
    };
    return { artifact, version };
}

/** One managed normalization for every artifact picture, mapped to the artifact's own error. */
async function artifactImage(data: string): Promise<ArtifactImageAsset> {
    try {
        const normalized = await normalizeManagedImage(Buffer.from(data, "base64"));
        return {
            data: Buffer.from(normalized.bytes).toString("base64"),
            etag: normalized.etag,
            thumbhash: normalized.thumbhash,
        };
    } catch (error: unknown) {
        throw new ArtifactInputError(
            error instanceof Error ? error.message : "The artifact picture is invalid.",
        );
    }
}

function withoutPreview(cover: ArtifactCover): ArtifactCover {
    const { preview: _preview, ...rest } = cover;
    return rest;
}

/** How a file of a version is measured, or undefined when the version does not show it. */
function mediaKindOf(
    type: ArtifactType,
    file: ArtifactFile,
    coverPath: string | undefined,
): ArtifactMediaKind | undefined {
    if (type === "video" && file.mimeType.startsWith("video/")) return "video";
    if (ARTIFACT_PICTURE_FORMATS[file.mimeType] === undefined) return undefined;
    // A Gen UI document may show any picture beside it, and its render document carries each
    // picture's size and ThumbHash.
    return coversByDefault(type) || type === "gen_ui" || file.path === coverPath
        ? "image"
        : undefined;
}

/** Refuse writing or removing the files a gen_ui version derives from its document. */
function refuseGenUiDerivedPaths(
    type: ArtifactType | undefined,
    files: readonly { readonly path: string }[],
    remove: readonly string[] = [],
): void {
    if (type === undefined) return;
    for (const path of [...files.map((file) => file.path), ...remove]) {
        if (isGenUiDerivedPath(type, path)) {
            throw new ArtifactInputError(
                `"${path}" is derived from the Gen UI document and cannot be written or removed; change "index.genui.json" instead.`,
            );
        }
    }
}

/** Measurements belong to bytes read as one media type. */
function mediaKey(file: Pick<ArtifactFile, "sha256" | "mimeType">): string {
    return `${file.sha256} ${file.mimeType}`;
}

function hasMedia(media: ArtifactFileMedia): boolean {
    return (
        media.width !== undefined ||
        media.height !== undefined ||
        media.durationMs !== undefined ||
        media.thumbhash !== undefined ||
        media.preview !== undefined
    );
}

/** Whether a type's cover is its own picture unless someone names another or clears it. */
function coversByDefault(type: ArtifactType): boolean {
    return type === "image" || type === "image_series";
}

/** The durable job indexing artifacts made before search. */
const SEARCH_BACKFILL_FUNCTION = "artifacts.search.backfill";
/** How many artifacts one backfill transaction indexes; each may read up to 1 MiB of text. */
const SEARCH_BACKFILL_BATCH = 20;

/** The durable removal of one upload, cancelled when the upload is used. */
function uploadOperationId(uploadId: string): string {
    return `artifact-upload:${uploadId}`;
}

function totalSize(files: readonly ArtifactFile[]): number {
    return files.reduce((total, file) => total + file.size, 0);
}

function deepFreeze<Value>(value: Value): Value {
    if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
    for (const child of Object.values(value)) deepFreeze(child);
    return Object.freeze(value);
}
