import { Type, type Static } from "@sinclair/typebox";
import type { BotAvatarAsset } from "../bots/index.js";
import { HappySessionAvatarClient, happySessionAvatarSchema } from "./HappySessionAvatar.js";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import type { AgentDraftSnapshot } from "@slopus/happy-agent-client";
import { isAgentPermissionMode } from "@slopus/happy-agent-base";
import type { ProviderUsage } from "@slopus/happy-providers";

import { normalizePermissionMode } from "../impl/permissionModes.js";
import type { UserInputRequest } from "../userInput/index.js";
import {
    createHappyAgentState,
    happyAgentStateContent,
    rememberHappyResolvedCommunication,
    toHappyCommunication,
    type HappyResolvedCommunication,
} from "./createHappyAgentState.js";
import {
    createHappySessionMetadata,
    MAX_HAPPY_ATTACHMENT_BYTES,
} from "./createHappySessionMetadata.js";
import { decryptHappyBlob } from "./crypto/decryptHappyBlob.js";
import {
    decryptHappyPayload,
    encryptHappyPayload,
    wrapHappyDataKey,
} from "./crypto/happyEncryption.js";
import {
    HAPPY_SESSION_RPC_METHODS,
    handleHappySessionRpc,
    type HappySetAvatarRequest,
} from "./handleHappySessionRpc.js";
import type { HappyConnectionConfiguration } from "./HappyCredentials.js";
import {
    HappyMessageRefused,
    type HappyInboundImage,
    type HappyInboundMessage,
    type HappyModel,
    type HappySessionSnapshot,
} from "./HappySession.js";
import {
    happyRemoteMessageId,
    happyRemoteMessageSchema,
    type HappyRemoteMessage,
    type HappySessionProtocolMessage,
} from "./HappyProtocol.js";
import type { HappySyncSession } from "./HappySync.js";
import type { HappySyncDatabase } from "./HappySyncDatabase.js";
import { readHappyRemoteInput } from "./readHappyRemoteInput.js";
import {
    HAPPY_RPC_MAX_JSON_BYTES,
    happyReadFailure,
    type HappyGitStateResponse,
    type HappyReadFileRequest,
    type HappyReadFileResponse,
    type HappyReadFileAtRevisionRequest,
    type HappyReadFileAtRevisionResponse,
} from "./HappyWorkspaceRead.js";
import { happyComposerDraftSnapshotSchema } from "./HappyComposerDraft.js";
import { createHappyAccountFingerprint } from "./credentials/createHappyAccountFingerprint.js";
import { requireDurableCommit } from "../impl/durableCommit.js";

const HTTP_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 2_000;
/**
 * How much earlier than its local record a remote session may claim to be created and still be
 * trusted as this daemon's, allowing for clock skew between this computer and Happy.
 */
const REMOTE_SESSION_CLOCK_SKEW_MS = 5 * 60_000;
const OUTBOX_BATCH = 50;
const INCOMING_PAGE = 100;
/** A session kicked continuously starts a full pass at most this often. */
const MIN_SYNC_PASS_INTERVAL_MS = 1_000;
const MAX_MISSING_SESSION_ERROR_BYTES = 4_096;

const missingSessionSchema = Type.Object({ error: Type.Literal("Session not found") });

/** The questions a published agent state holds, read back to know what the phone was told. */
const publishedQuestionsSchema = Type.Object({
    communications: Type.Record(Type.String(), Type.Unknown()),
});

/** Push copy for Happy's session-event push, kept free of anything the session says. */
const QUESTION_PUSH = {
    body: "An agent is waiting for your answer.",
    kind: "question",
    title: "Question",
} as const;
const PERMISSION_PUSH = {
    body: "An agent is waiting for your permission.",
    kind: "permission",
    title: "Permission request",
} as const;

/** Only the session messages endpoint can establish that its binding has disappeared. */
class HappyRemoteSessionMissing extends Error {
    constructor(readonly remoteSessionId: string) {
        super("Happy no longer has this conversation.");
    }
}

/** The socket surface this client needs, which is the part of Socket.IO it uses. */
export interface HappySocket {
    connected?: boolean;
    connect: () => void;
    disconnect: () => void;
    emit: (event: string, ...values: unknown[]) => void;
    on: (event: string, listener: (...values: any[]) => void) => void;
}

/**
 * What this client asks of the module it belongs to.
 *
 * Everything a person does on the phone is an act on a conversation, and a conversation is the
 * module's business rather than the socket's. Naming that as a narrow contract is what lets the
 * wire handling here be exercised on its own, without a daemon behind it.
 */
export interface HappySessionOperations {
    /** Undefined for project sessions; null explicitly removes a bot's picture. */
    sessionAvatarAsset?: (
        ctx: Context,
        agentId: string,
    ) => Promise<BotAvatarAsset | null | undefined>;
    /** Puts a picture the phone chose on this session's bot; throws for a session with none. */
    setSessionAvatar?: (
        ctx: Context,
        agentId: string,
        bytes: Uint8Array,
        contentType: "image/jpeg" | "image/png" | "image/webp",
    ) => Promise<void>;
    /** Stops whatever the agent is doing. */
    abort: (ctx: Context, agentId: string) => Promise<void>;

    /** Records what a person answered on the phone. */
    answerQuestion: (
        ctx: Context,
        agentId: string,
        requestId: string,
        answers: Record<string, unknown>,
    ) => Promise<void>;

    /** Ends a session, as the phone's kill switch does. */
    archiveSession: (ctx: Context, sessionId: string) => Promise<void>;
    leaveTask?: (ctx: Context, agentId: string) => Promise<void>;

    /** Dismisses a question the person chose not to answer. */
    cancelQuestion: (ctx: Context, agentId: string, requestId: string) => Promise<void>;

    /** The session workspace's changes against its Git comparison base. */
    gitState: (ctx: Context, agentId: string) => Promise<HappyGitStateResponse>;

    /**
     * Gives this session a fresh key and tag and queues its recent history again.
     *
     * Called when Happy holds this session's tag under a data key the phone can read and this
     * daemon cannot match, so everything published there is unreadable on the phone.
     */
    replaceRemoteSession: (ctx: Context, agentId: string) => Promise<void>;

    /** Every model the phone may offer, across providers. */
    models: () => readonly HappyModel[];

    /** The questions this agent is waiting on right now. */
    pendingQuestions: (ctx: Context, agentId: string) => Promise<readonly UserInputRequest[]>;

    /** Latest advisory account quota for a provider, when one has been reported. */
    providerUsage: (providerId: string) => ProviderUsage | null;

    /** One bounded current file inside the session's workspace. */
    readFile: (
        ctx: Context,
        agentId: string,
        request: HappyReadFileRequest,
    ) => Promise<HappyReadFileResponse>;

    /** One bounded historical file at the phone's pinned comparison revision. */
    readFileAtRevision: (
        ctx: Context,
        agentId: string,
        request: HappyReadFileAtRevisionRequest,
    ) => Promise<HappyReadFileAtRevisionResponse>;

    /** One session as Happy needs to describe it, or nothing when it is gone. */
    session: (ctx: Context, agentId: string) => Promise<HappySessionSnapshot | undefined>;

    /** Makes a Happy-side composer edit part of Happy Agent's authoritative draft. */
    saveDraft: (ctx: Context, agentId: string, draft: AgentDraftSnapshot) => Promise<void>;

    /** Delivers what a person said on the phone, and what they chose to say it with. */
    submit: (ctx: Context, agentId: string, message: HappyInboundMessage) => Promise<void>;
}

export interface HappySessionClientOptions {
    readonly agentId: string;
    readonly configuration: HappyConnectionConfiguration;
    /** The lifetime this client's own work runs on; it outlives whoever created it. */
    readonly context: Context;
    readonly fetch?: typeof fetch;
    readonly operations: HappySessionOperations;
    /** Account-scoped Happy project identity, when project reconciliation succeeded. */
    readonly projectId?: () => Promise<string | undefined>;
    readonly sessionId: string;
    /**
     * Opens this session's socket once Happy has given it an id. In the daemon that is a view of
     * the machine connection, which carries every session (see `HappySessionSockets`).
     */
    readonly socket: (remoteSessionId: string) => HappySocket;
    readonly sync: HappySyncDatabase;
    readonly version: string;
}

const remoteSessionSchema = Type.Object(
    {
        session: Type.Object(
            {
                agentState: Type.Optional(Type.Union([Type.String(), Type.Null()])),
                agentStateVersion: Type.Optional(Type.Number()),
                avatar: Type.Optional(Type.Unknown()),
                createdAt: Type.Optional(Type.Number()),
                dataEncryptionKey: Type.Optional(Type.Union([Type.String(), Type.Null()])),
                id: Type.String({ minLength: 1 }),
                metadata: Type.Optional(Type.String()),
                metadataVersion: Type.Number(),
            },
            { additionalProperties: true },
        ),
    },
    { additionalProperties: true },
);

const messagePageSchema = Type.Object(
    { hasMore: Type.Optional(Type.Boolean()), messages: Type.Array(Type.Unknown()) },
    { additionalProperties: true },
);

const acknowledgementSchema = Type.Object(
    {
        metadata: Type.Optional(Type.String()),
        result: Type.Optional(Type.String()),
        version: Type.Optional(Type.Number()),
    },
    { additionalProperties: true },
);

const encryptedMetadataUpdateSchema = Type.Object(
    {
        value: Type.String(),
        version: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: true },
);

type EncryptedMetadataUpdate = Static<typeof encryptedMetadataUpdateSchema>;

const sessionMetadataUpdateSchema = Type.Object(
    {
        body: Type.Object(
            {
                id: Type.String({ minLength: 1 }),
                metadata: Type.Optional(Type.Union([Type.Null(), encryptedMetadataUpdateSchema])),
                t: Type.Literal("update-session"),
            },
            { additionalProperties: true },
        ),
    },
    { additionalProperties: true },
);

const downloadSchema = Type.Object(
    { downloadUrl: Type.String({ minLength: 1 }) },
    { additionalProperties: true },
);

const recordSchema = Type.Record(Type.String(), Type.Unknown());

const rpcRequestSchema = Type.Object(
    { method: Type.String(), params: Type.String() },
    { additionalProperties: true },
);

/**
 * One Happy Agent session as it appears on the phone.
 *
 * Everything Happy knows about a session goes through here: the session is
 * created, its messages are delivered, what the person sends comes back, and
 * what Happy Agent is doing is published as it changes. The loop is deliberately dull —
 * do everything owed, then wait to be told there is more — because that is what
 * makes it safe to interrupt at any point and pick up where it stopped.
 */
/** A catalog or provider change that can alter what some sessions publish to Happy. */
export interface HappySessionChange {
    readonly projectId?: string;
    readonly providerId?: string;
    readonly workspaceId?: string;
}

export class HappySessionClient {
    readonly #accountFingerprint: string;
    readonly #options: HappySessionClientOptions;
    readonly #closeController = new AbortController();
    #remoteController = new AbortController();
    readonly #completedQuestions = new Map<string, HappyResolvedCommunication>();
    readonly #questionFirstSeen = new Map<string, number>();
    /** Pending questions the phone has already been notified about, or already held on hydration. */
    readonly #questionsAnnounced = new Set<string>();
    readonly #pendingAttachments = new Map<string, Promise<HappyInboundImage | undefined>>();
    #agentStateVersion: number | undefined;
    #avatarClient: HappySessionAvatarClient | undefined;
    #avatarSync: Promise<void> | undefined;
    #avatarRequestedVersion = -1;
    #avatarCompletedVersion = -1;
    #avatarFailures = 0;
    #avatarRetryTimer: NodeJS.Timeout | undefined;
    #archiveStartedAt: number | undefined;
    #archiving = false;
    #closed = false;
    /** An unreadable remote session is replaced at most once per client lifetime. */
    #replacedRemoteSession = false;
    #sessionRecovery: "available" | "reattaching" | "recovered" | "paused" = "available";
    // A new session is created with no agent state, so nothing is owed until a question arrives.
    #lastAgentState: string | undefined = "null";
    /**
     * The metadata Happy is known to hold, compared by content rather than bytes: the phone
     * re-serializes the whole object through its own schema, so its copy of the same facts comes
     * back with keys in another order, and that must not read as a change to publish.
     */
    #lastMetadata: Record<string, unknown> | undefined;
    #metadataBase: Record<string, unknown> = {};
    #taskSession = false;
    #metadataOnlyArchive = false;
    #onArchiveConnected: (() => void) | undefined;
    #metadataVersion: number | undefined;
    /** Ends the wait for the next paced pass early. */
    #hurry: (() => void) | undefined;
    #projectIdSent: string | undefined;
    #needsAnotherSync = false;
    #pendingMetadataUpdate: EncryptedMetadataUpdate | undefined;
    #passStartedAt = Number.NEGATIVE_INFINITY;
    #retryTimer: NodeJS.Timeout | undefined;
    #sentSessionEnd = false;
    #socket: HappySocket | undefined;
    #started = false;
    /** Where the last published snapshot lives and which provider runs it. */
    #subject: HappySessionChange | undefined;
    #summaryTitle: string | undefined;
    #summaryUpdatedAt = Date.now();
    #syncPromise: Promise<void> | undefined;
    /** Someone is waiting for the running loop to finish, so it is not paced. */
    #urgent = false;
    /** Gives up each answer still owed; a dropped connection loses them all. */
    readonly #unanswered = new Set<() => void>();
    #finishFirstPass!: () => void;
    readonly #firstPass = new Promise<void>((resolve) => {
        this.#finishFirstPass = resolve;
    });

    constructor(options: HappySessionClientOptions) {
        this.#options = options;
        this.#accountFingerprint = createHappyAccountFingerprint(
            options.configuration.credentials,
            options.configuration.serverUrl,
        );
    }

    /** Begins keeping this session in step with Happy. */
    start(): void {
        if (this.#closed || this.#started) return;
        this.#started = true;
        this.kick();
    }

    /** Says there is something new to send, without waiting for it to be sent. */
    kick(): void {
        if (this.#closed || this.#sessionRecovery === "paused") return;
        if (this.#syncPromise !== undefined) {
            this.#needsAnotherSync = true;
            return;
        }
        this.#clearRetry();
        this.#syncPromise = this.#runSyncLoop().finally(() => {
            this.#syncPromise = undefined;
            this.#urgent = false;
        });
    }

    /**
     * Whether a change to this project, workspace, or provider can alter what the session
     * publishes. A session that has not read its own snapshot yet cannot tell, so it always can.
     */
    concerns(change: HappySessionChange): boolean {
        const subject = this.#subject;
        if (subject === undefined) return true;
        return (
            (change.projectId !== undefined && change.projectId === subject.projectId) ||
            (change.workspaceId !== undefined && change.workspaceId === subject.workspaceId) ||
            (change.providerId !== undefined && change.providerId === subject.providerId)
        );
    }

    /** Sends everything owed and waits for it, which is what a test or a shutdown needs. */
    async settle(): Promise<void> {
        this.#hurryNextPass();
        this.kick();
        await this.#syncPromise;
        await this.#avatarSync;
    }

    /**
     * Settles once the first pass has finished, however it ended, without hurrying any pass or
     * waiting for the ones after it.
     */
    async firstPass(): Promise<void> {
        await this.#firstPass;
    }

    /** Tells Happy the session has ended, and stops. */
    async archive(options: { readonly metadataOnly?: boolean } = {}): Promise<void> {
        if (this.#closed || this.#archiving) return;
        this.#archiving = true;
        this.#metadataOnlyArchive = options.metadataOnly === true;
        this.#clearRetry();
        this.#clearAvatarRetry();
        try {
            this.#hurryNextPass();
            if (!this.#metadataOnlyArchive) this.kick();
            await this.#syncPromise;
            if (this.#metadataOnlyArchive) {
                await this.#archiveStoredMetadata().catch((error) => {
                    this.#options.context.log.debug(
                        "Happy did not accept the membership retirement marker.",
                        {},
                        error,
                    );
                });
            }
            await this.#sendSessionEnd();
            const remoteSessionId = await this.#remoteSessionId();
            if (remoteSessionId !== undefined) {
                await this.#request(
                    `${this.#options.configuration.serverUrl}/v1/sessions/${encodeURIComponent(remoteSessionId)}/archive`,
                    { method: "POST" },
                );
            }
        } catch (error) {
            // Happy is optional; the session ends in Happy Agent whatever the server says.
            this.#options.context.log.debug("Happy did not accept the archive.", {}, error);
        } finally {
            await this.close();
        }
    }

    /** Marks only the relay's stored snapshot retired, without reading the task again. */
    async #archiveStoredMetadata(): Promise<void> {
        const state = await this.#options.sync.readSession(
            this.#options.context,
            this.#options.agentId,
        );
        if (state?.remoteSessionId === undefined) return;
        this.#ensureSocket(state.remoteSessionId);
        const socket = this.#socket;
        if (socket === undefined) return;
        if (socket.connected === false) {
            await new Promise<void>((resolve, reject) => {
                const finish = (error?: Error) => {
                    clearTimeout(timer);
                    this.#onArchiveConnected = undefined;
                    this.#unanswered.delete(disconnected);
                    this.#closeController.signal.removeEventListener("abort", disconnected);
                    if (error === undefined) resolve();
                    else reject(error);
                };
                const disconnected = () =>
                    finish(new Error("Happy disconnected before retirement."));
                const timer = setTimeout(
                    () => finish(new Error("Happy did not connect in time.")),
                    HTTP_TIMEOUT_MS,
                );
                timer.unref();
                this.#unanswered.add(disconnected);
                this.#closeController.signal.addEventListener("abort", disconnected, {
                    once: true,
                });
                this.#onArchiveConnected = () => finish();
            });
        }
        // The relay's versions begin at zero. -1 guarantees a read-only conflict, including
        // after restart when no local snapshot exists. Never POST by tag: a removed session
        // must stay removed. Only already-published encrypted metadata is read here.
        let version = -1;
        const archived = {
            lifecycleState: "archived",
            archivedBy: "rig",
            archiveReason: "You left this task.",
            lifecycleStateSince: (this.#archiveStartedAt ??= Date.now()),
        };
        let metadata: Record<string, unknown> =
            this.#metadataVersion === undefined ? archived : { ...this.#metadataBase };
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const answer = await this.#emitWithAck("update-metadata", {
                sid: state.remoteSessionId,
                expectedVersion: version,
                metadata: this.#encode(state, metadata),
            });
            if (!Value.Check(acknowledgementSchema, answer))
                throw new Error("Invalid retirement response.");
            if (answer.result === "success" && version >= 0) return;
            if (
                answer.result !== "version-mismatch" ||
                answer.version === undefined ||
                answer.metadata === undefined
            ) {
                throw new Error("Happy refused the retirement marker.");
            }
            const published = this.#decode(state, answer.metadata);
            if (!Value.Check(recordSchema, published))
                throw new Error("Unreadable session metadata.");
            version = answer.version;
            // These are only the account's previously published fields, including any phone
            // edits. Retirement may preserve them but must never add fresh catalog facts.
            metadata = {
                ...published,
                ...archived,
            };
        }
        throw new Error("Happy metadata kept changing during retirement.");
    }

    /** Stops talking to Happy and releases everything held for it. */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        this.#finishFirstPass();
        this.#clearRetry();
        this.#clearAvatarRetry();
        await this.#sendSessionEnd().catch(() => undefined);
        this.#closeController.abort();
        this.#socket?.disconnect();
        this.#socket = undefined;
        await this.#syncPromise?.catch(() => undefined);
        await this.#avatarSync?.catch(() => undefined);
    }

    /** Releases a mobile subscription while preserving the conversation and its live turn. */
    async unsubscribe(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        this.#finishFirstPass();
        this.#clearRetry();
        this.#clearAvatarRetry();
        this.#closeController.abort();
        this.#socket?.disconnect();
        this.#socket = undefined;
        await this.#syncPromise?.catch(() => undefined);
        await this.#avatarSync?.catch(() => undefined);
    }

    async #runSyncLoop(): Promise<void> {
        do {
            if (!this.#urgent) await this.#paceNextPass();
            if (this.#closed) return;
            this.#needsAnotherSync = false;
            this.#passStartedAt = Date.now();
            try {
                if (this.#metadataOnlyArchive) return;
                const state = await this.#ensureRemoteSession();
                if (state?.remoteSessionId === undefined || this.#closed) return;
                if (this.#metadataOnlyArchive) return;
                this.#ensureSocket(state.remoteSessionId);
                await this.#flushOutbox(state);
                if (this.#metadataOnlyArchive) return;
                if (!this.#archiving) await this.#fetchIncoming(state);
                await this.#applyPendingMetadata(state);
                const snapshot = await this.#session();
                if (this.#metadataOnlyArchive) return;
                this.#subject = {
                    ...(snapshot.project === undefined ? {} : { projectId: snapshot.project.id }),
                    providerId: snapshot.providerId,
                    ...(snapshot.workspace === undefined
                        ? {}
                        : { workspaceId: snapshot.workspace.id }),
                };
                await this.#syncMetadata(state, snapshot);
                this.#sendKeepAlive(state.remoteSessionId, snapshot);
                await this.#syncAgentState(state, snapshot);
                this.#kickAvatar(snapshot);
            } catch (error) {
                if (error instanceof HappyRemoteSessionMissing) {
                    if (this.#archiving || this.#closed) return;
                    if (this.#sessionRecovery !== "available") {
                        this.#pauseMissingSession();
                        return;
                    }
                    // Local active conversations own their publication. A remote-only deletion
                    // is repaired once, using the same tag, key and complete durable queue.
                    // Keep the old durable binding until POST succeeds so changing its id and
                    // resetting the incoming cursor commit together.
                    this.#sessionRecovery = "reattaching";
                    this.#options.context.log.warn(
                        "Happy is reattaching a missing conversation; queued messages are retained.",
                        {},
                    );
                    this.#resetRemoteHydration();
                    this.#needsAnotherSync = true;
                    continue;
                }
                this.#options.context.log.debug("Happy synchronization will retry.", {}, error);
                this.#scheduleRetry();
                return;
            } finally {
                this.#finishFirstPass();
            }
        } while (this.#needsAnotherSync && !this.#closed);
    }

    #pauseMissingSession(): void {
        this.#sessionRecovery = "paused";
        this.#clearRetry();
        this.#resetRemoteHydration();
        this.#options.context.log.warn(
            "Happy conversation synchronization is paused because the reattached conversation is missing or has an unexpected key. Queued messages are retained until its mobile connection is recreated.",
            {},
        );
    }

    #resetRemoteHydration(): void {
        this.#remoteController.abort();
        this.#remoteController = new AbortController();
        this.#socket?.disconnect();
        this.#socket = undefined;
        for (const abandon of this.#unanswered) abandon();
        this.#metadataVersion = undefined;
        this.#lastMetadata = undefined;
        this.#metadataBase = {};
        this.#pendingMetadataUpdate = undefined;
        this.#agentStateVersion = undefined;
        this.#lastAgentState = undefined;
        this.#projectIdSent = undefined;
        this.#pendingAttachments.clear();
        this.#sentSessionEnd = false;
        this.#avatarClient = undefined;
        this.#avatarRequestedVersion = -1;
        this.#avatarCompletedVersion = -1;
        this.#clearAvatarRetry();
    }

    /**
     * Waits until the next full pass is due.
     *
     * Every durable event of a working agent kicks its session, and a pass re-reads the whole
     * session and asks Happy for new messages. Starting the next pass the moment the last one
     * finished made one streaming agent cost tens of passes a second on the daemon's only thread.
     * A quiet session still publishes a change at once; a busy one batches what arrives meanwhile.
     * A caller waiting on {@link settle} or {@link archive} is never paced.
     */
    async #paceNextPass(): Promise<void> {
        const wait = this.#passStartedAt + MIN_SYNC_PASS_INTERVAL_MS - Date.now();
        if (wait <= 0) return;
        const signal = this.#closeController.signal;
        await new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener("abort", done);
                this.#hurry = undefined;
                resolve();
            };
            const timer = setTimeout(done, wait);
            timer.unref();
            signal.addEventListener("abort", done, { once: true });
            this.#hurry = done;
        });
    }

    #hurryNextPass(): void {
        this.#urgent = true;
        this.#hurry?.();
    }

    #kickAvatar(snapshot: HappySessionSnapshot): void {
        const read = this.#options.operations.sessionAvatarAsset;
        const client = this.#avatarClient;
        if (
            this.#closed ||
            this.#archiving ||
            snapshot.bot === undefined ||
            snapshot.avatarVersion === undefined ||
            client === undefined ||
            read === undefined
        )
            return;
        if (this.#avatarRequestedVersion !== snapshot.avatarVersion) {
            this.#avatarRequestedVersion = snapshot.avatarVersion;
            this.#avatarFailures = 0;
            this.#clearAvatarRetry();
        }
        if (
            this.#avatarSync !== undefined ||
            this.#avatarRetryTimer !== undefined ||
            this.#avatarFailures > 5 ||
            this.#avatarCompletedVersion === this.#avatarRequestedVersion
        )
            return;
        // Image HTTP never holds up message delivery, keepalives, questions, or metadata.
        this.#avatarSync = (async () => {
            while (!this.#closed && this.#avatarCompletedVersion !== this.#avatarRequestedVersion) {
                const activeClient = this.#avatarClient;
                if (this.#archiving || activeClient === undefined) return;
                const version = this.#avatarRequestedVersion;
                const asset = await read.call(
                    this.#options.operations,
                    this.#options.context,
                    this.#options.agentId,
                );
                if (this.#closed) return;
                await activeClient.sync(asset);
                if (this.#avatarClient !== activeClient) continue;
                this.#avatarCompletedVersion = version;
                this.#avatarFailures = 0;
            }
        })()
            .catch((error: unknown) => {
                if (!this.#closed && !this.#archiving) {
                    this.#options.context.log.debug(
                        "Happy could not synchronize the session picture.",
                        {},
                        error,
                    );
                    // Optional artwork has its own finite backoff. It never polls chat.
                    this.#avatarFailures++;
                    if (this.#avatarFailures <= 5) {
                        this.#avatarRetryTimer = setTimeout(
                            () => {
                                this.#avatarRetryTimer = undefined;
                                this.#kickAvatar({
                                    ...snapshot,
                                    avatarVersion: this.#avatarRequestedVersion,
                                });
                            },
                            2_000 * 2 ** (this.#avatarFailures - 1),
                        );
                        this.#avatarRetryTimer.unref();
                    }
                }
            })
            .finally(() => {
                this.#avatarSync = undefined;
            });
    }

    #clearAvatarRetry(): void {
        if (this.#avatarRetryTimer !== undefined) clearTimeout(this.#avatarRetryTimer);
        this.#avatarRetryTimer = undefined;
    }

    async #ensureRemoteSession(): Promise<HappySyncSession | undefined> {
        const ctx = this.#options.context;
        const current = await this.#options.sync.readSession(ctx, this.#options.agentId);
        if (current === undefined) return undefined;
        if (current.credentialFingerprint !== this.#accountFingerprint) return undefined;
        const projectId =
            this.#options.projectId === undefined ? undefined : await this.#options.projectId();
        if (
            this.#metadataVersion !== undefined &&
            current.remoteSessionId !== undefined &&
            projectId === this.#projectIdSent
        ) {
            return current;
        }
        const metadata = await this.#metadata();
        const encoded = this.#encode(current, metadata);
        const wrappedKey = await this.#dataEncryptionKey(current);
        // A key recorded just now for a first creation is compared exactly, like any recorded one.
        const sent =
            wrappedKey !== null && current.remoteSessionId === undefined
                ? { ...current, dataEncryptionKeyBase64: wrappedKey }
                : current;
        const response = await this.#request(
            `${this.#options.configuration.serverUrl}/v1/sessions`,
            {
                body: JSON.stringify({
                    agentState: null,
                    dataEncryptionKey: wrappedKey,
                    // Deleting this computer from Happy deletes the sessions it published.
                    ...(this.#options.configuration.machineId === undefined
                        ? {}
                        : { machineId: this.#options.configuration.machineId }),
                    metadata: encoded,
                    ...(this.#options.projectId === undefined ? {} : { projectId }),
                    tag: current.tag,
                }),
                method: "POST",
            },
        );
        const body: unknown = await response.json();
        if (this.#closed || (this.#archiving && this.#sessionRecovery === "reattaching"))
            return undefined;
        if (!Value.Check(remoteSessionSchema, body)) {
            throw new Error("Happy returned a session Happy Agent could not read.");
        }
        const remote = body.session;
        if (!this.#readableRemoteSession(sent, remote)) {
            if (this.#sessionRecovery === "reattaching") {
                this.#pauseMissingSession();
                return undefined;
            }
            if (this.#archiving) {
                // Retiring it needs no replacement: the phone could never read it anyway.
                await this.#deleteRemoteSession(remote.id);
                await ctx.inTx(async (txCtx) => {
                    await this.#options.sync.clearRemoteSession(
                        txCtx,
                        this.#options.agentId,
                        Date.now(),
                    );
                });
                return undefined;
            }
            if (this.#replacedRemoteSession) {
                throw new Error("Happy holds this session under a key Happy Agent does not have.");
            }
            this.#replacedRemoteSession = true;
            await this.#replaceRemoteSession(remote.id);
            return await this.#ensureRemoteSession();
        }
        const bound = await ctx.inTx(async (txCtx) => {
            if (this.#closed || (this.#archiving && this.#sessionRecovery === "reattaching"))
                return false;
            const applied = await this.#options.sync.setRemoteSession(
                txCtx,
                this.#options.agentId,
                remote.id,
                Date.now(),
                current,
            );
            if (!applied) return false;
            if (
                sent.dataEncryptionKeyBase64 === undefined &&
                typeof remote.dataEncryptionKey === "string" &&
                current.encryptionVariant === "dataKey"
            ) {
                // Bound before keys were recorded and judged this daemon's, so later checks are exact.
                await this.#options.sync.setDataEncryptionKey(
                    txCtx,
                    this.#options.agentId,
                    remote.dataEncryptionKey as string,
                    Date.now(),
                );
            }
            return true;
        });
        if (!bound || this.#closed) return undefined;
        if (this.#sessionRecovery === "reattaching") {
            this.#sessionRecovery = "recovered";
            this.#options.context.log.warn(
                "Happy reattached the conversation and will deliver its queued messages.",
                {},
            );
        }
        // Old relays omit avatar entirely. Missing/invalid optional artwork must not break chat.
        if (remote.avatar === null || Value.Check(happySessionAvatarSchema, remote.avatar)) {
            this.#avatarClient = new HappySessionAvatarClient({
                configuration: this.#options.configuration,
                state: { ...current, remoteSessionId: remote.id },
                remote: remote.avatar,
                ...(this.#options.fetch === undefined ? {} : { fetch: this.#options.fetch }),
                signal: AbortSignal.any([
                    this.#closeController.signal,
                    this.#remoteController.signal,
                ]),
                version: this.#options.version,
            });
            this.#avatarCompletedVersion = -1;
        }
        this.#metadataVersion = remote.metadataVersion;
        this.#projectIdSent = projectId;
        this.#agentStateVersion = remote.agentStateVersion ?? 0;
        // Creating by tag may answer with a session that already existed. State it
        // already holds must be reconciled rather than assumed to match.
        this.#lastAgentState =
            remote.agentState === undefined || remote.agentState === null ? "null" : undefined;
        if (typeof remote.agentState === "string") {
            this.#rememberAnnouncedQuestions(current, remote.agentState);
        }
        if (remote.metadata !== undefined) {
            const decoded = this.#decode(current, remote.metadata);
            if (Value.Check(recordSchema, decoded)) {
                await this.#applyRemoteComposerState(decoded);
                this.#metadataBase = decoded;
            }
        }
        if (remote.metadata === encoded) {
            this.#lastMetadata = metadata;
            this.#metadataBase = { ...metadata };
        }
        return await this.#options.sync.readSession(ctx, this.#options.agentId);
    }

    /**
     * The wrapped data key sent when creating this session, or null for a legacy account.
     *
     * Wrapping is randomized, so the bytes are recorded before the first request and every retry
     * sends the same ones: that is what lets the key Happy returns be recognized as this daemon's.
     * A session bound before keys were recorded is not given one here; its remote key is judged
     * by {@link #readableRemoteSession} instead.
     */
    async #dataEncryptionKey(current: HappySyncSession): Promise<string | null> {
        const encryption = this.#options.configuration.credentials.encryption;
        if (encryption.type !== "dataKey") return null;
        if (current.dataEncryptionKeyBase64 !== undefined) return current.dataEncryptionKeyBase64;
        const wrapped = Buffer.from(
            wrapHappyDataKey(decodeKey(current.encryptionKeyBase64), encryption.publicKey),
        ).toString("base64");
        if (current.remoteSessionId !== undefined) return wrapped;
        await this.#options.context.inTx(async (txCtx) => {
            await this.#options.sync.setDataEncryptionKey(
                txCtx,
                this.#options.agentId,
                wrapped,
                Date.now(),
            );
        });
        return wrapped;
    }

    /**
     * Whether the phone reads this remote session with the key this daemon encrypts with.
     *
     * Creating by tag answers with whatever session already holds that tag, under the data key it
     * was created with; the key sent with the request is ignored. Happy stores the wrapped key
     * verbatim, so a recorded key must come back byte for byte. A session bound before keys were
     * recorded cannot be compared that way: one Happy created before this daemon's own record of
     * it was created under an earlier key, because a record is only ever replaced together with
     * its key. Metadata that does not decrypt is unreadable whatever the key says. Legacy
     * accounts encrypt with the account secret, which cannot differ for the same account.
     */
    #readableRemoteSession(
        current: HappySyncSession,
        remote: { createdAt?: number; dataEncryptionKey?: string | null; metadata?: string },
    ): boolean {
        if (remote.metadata !== undefined) {
            if (!Value.Check(recordSchema, this.#decode(current, remote.metadata))) return false;
        }
        if (current.encryptionVariant !== "dataKey") return true;
        if (remote.dataEncryptionKey === undefined) return true;
        if (remote.dataEncryptionKey === null) return false;
        if (current.dataEncryptionKeyBase64 !== undefined) {
            return Buffer.from(remote.dataEncryptionKey, "base64").equals(
                Buffer.from(current.dataEncryptionKeyBase64, "base64"),
            );
        }
        return (
            remote.createdAt === undefined ||
            remote.createdAt >= current.createdAt - REMOTE_SESSION_CLOCK_SKEW_MS
        );
    }

    /**
     * Retires a remote session the phone cannot read and starts this one afresh.
     *
     * The orphan is deleted first, as best effort: it is unreadable on the phone either way, and
     * the new tag means it can never be answered for this session again.
     */
    async #replaceRemoteSession(remoteSessionId: string): Promise<void> {
        const { agentId, context } = this.#options;
        context.log.warn("Happy holds this session under another key; publishing it afresh.", {
            agentId,
            remoteSessionId,
        });
        await this.#deleteRemoteSession(remoteSessionId);
        await this.#options.operations.replaceRemoteSession(context, agentId);
    }

    /** Deletes a remote session the phone cannot read, as best effort. */
    async #deleteRemoteSession(remoteSessionId: string): Promise<void> {
        const { context } = this.#options;
        try {
            const response = await (this.#options.fetch ?? fetch)(
                `${this.#options.configuration.serverUrl}/v1/sessions/${encodeURIComponent(remoteSessionId)}`,
                {
                    headers: {
                        Authorization: `Bearer ${this.#options.configuration.credentials.token}`,
                        "X-Happy-Client": `rig/${this.#options.version}`,
                    },
                    method: "DELETE",
                    signal: this.#signal(),
                },
            );
            await response.body?.cancel().catch(() => undefined);
            if (!response.ok && response.status !== 404) {
                throw new Error(`Happy answered with HTTP ${String(response.status)}.`);
            }
        } catch (error) {
            context.log.debug("Happy kept an unreadable session.", { remoteSessionId }, error);
        }
    }

    #ensureSocket(remoteSessionId: string): void {
        if (this.#socket !== undefined) return;
        const socket = this.#options.socket(remoteSessionId);
        socket.on("connect", () => {
            if (this.#socket !== socket || this.#closed) return;
            this.#onArchiveConnected?.();
            // Happy does not replay missed updates, including edits between HTTP hydration and
            // the first connection. A forced CAS retrieves them through a version conflict.
            this.#lastMetadata = undefined;
            for (const method of HAPPY_SESSION_RPC_METHODS) {
                if (method === "leaveTask" && !this.#taskSession) continue;
                socket.emit("rpc-register", { method: `${remoteSessionId}:${method}` });
            }
            this.kick();
        });
        // The pass waiting on one of them fails now rather than at its timeout, and the next
        // `connect` starts it again.
        socket.on("disconnect", () => {
            if (this.#socket !== socket) return;
            for (const abandon of this.#unanswered) abandon();
        });
        socket.on("update", (value: unknown) => {
            if (this.#socket !== socket || this.#closed) return;
            if (
                Value.Check(sessionMetadataUpdateSchema, value) &&
                value.body.id === remoteSessionId &&
                value.body.metadata !== undefined &&
                value.body.metadata !== null &&
                (this.#pendingMetadataUpdate === undefined ||
                    value.body.metadata.version > this.#pendingMetadataUpdate.version)
            ) {
                this.#pendingMetadataUpdate = value.body.metadata;
            }
            this.kick();
        });
        socket.on("rpc-request", (request: unknown, callback: (response: string) => void) => {
            if (this.#socket !== socket || this.#closed) return;
            void this.#handleRpcRequest(remoteSessionId, request, callback);
        });
        this.#socket = socket;
        socket.connect();
    }

    async #flushOutbox(state: HappySyncSession): Promise<void> {
        const remoteSessionId = state.remoteSessionId;
        if (remoteSessionId === undefined) return;
        while (!this.#closed) {
            const pending = await this.#options.sync.pending(
                this.#options.context,
                this.#options.agentId,
                OUTBOX_BATCH,
            );
            if (pending.length === 0) return;
            // Once the server has these, a lost copy here would be regenerated under new IDs.
            await requireDurableCommit(this.#options.context);
            await this.#request(
                `${this.#options.configuration.serverUrl}/v3/sessions/${encodeURIComponent(remoteSessionId)}/messages`,
                {
                    body: JSON.stringify({
                        messages: pending.map((message) => ({
                            content: this.#encode(state, message.payload),
                            localId: message.localId,
                        })),
                    }),
                    method: "POST",
                },
                remoteSessionId,
            );
            await this.#options.context.inTx(async (txCtx) => {
                await this.#options.sync.acknowledge(
                    txCtx,
                    this.#options.agentId,
                    pending.map((message) => message.localId),
                    Date.now(),
                );
            });
        }
    }

    async #fetchIncoming(state: HappySyncSession): Promise<void> {
        const remoteSessionId = state.remoteSessionId;
        if (remoteSessionId === undefined) return;
        let after = state.lastRemoteSeq;
        while (!this.#closed) {
            const url = new URL(
                `${this.#options.configuration.serverUrl}/v3/sessions/${encodeURIComponent(remoteSessionId)}/messages`,
            );
            url.searchParams.set("after_seq", String(after));
            url.searchParams.set("limit", String(INCOMING_PAGE));
            const response = await this.#request(url.toString(), {}, remoteSessionId);
            const body: unknown = await response.json();
            if (!Value.Check(messagePageSchema, body)) {
                throw new Error("Happy returned a message page Happy Agent could not read.");
            }
            const messages = body.messages.filter((message): message is HappyRemoteMessage =>
                Value.Check(happyRemoteMessageSchema, message),
            );
            let highest = after;
            for (const message of messages) {
                const settled = await this.#handleRemoteMessage(state, message);
                highest = Math.max(highest, message.seq);
                if (settled) await this.#advanceRemoteSequence(highest);
            }
            if (body.hasMore !== true || highest === after) return;
            after = highest;
        }
    }

    async #advanceRemoteSequence(seq: number): Promise<void> {
        await this.#options.context.inTx(async (txCtx) => {
            await this.#options.sync.advanceRemoteSequence(
                txCtx,
                this.#options.agentId,
                seq,
                Date.now(),
            );
            // Losing the cursor while the message it covers survived would deliver it twice.
            await requireDurableCommit(txCtx);
        });
    }

    /**
     * Delivers one message from the phone, and says whether it may be marked read.
     *
     * An attachment arrives as its own message just before the words that go with
     * it, so an attachment is held rather than delivered, and the position is not
     * advanced until the message that claims it has been delivered too.
     */
    async #handleRemoteMessage(
        state: HappySyncSession,
        message: HappyRemoteMessage,
    ): Promise<boolean> {
        if (this.#archiving) return false;
        const decrypted = this.#decode(state, message.content.c);
        const incoming = readHappyRemoteInput(decrypted);
        if (incoming === undefined || incoming.kind === "echo") {
            return this.#pendingAttachments.size === 0;
        }
        if (incoming.kind === "attachment") {
            if (!this.#pendingAttachments.has(message.id)) {
                this.#pendingAttachments.set(
                    message.id,
                    this.#downloadAttachment(state, incoming).catch(() => undefined),
                );
            }
            return false;
        }
        const attachments = await Promise.all(this.#pendingAttachments.values());
        this.#pendingAttachments.clear();
        const permissionMode = incoming.selection.permissionMode;
        try {
            await this.#options.operations.submit(this.#options.context, this.#options.agentId, {
                images: attachments.filter(
                    (attachment): attachment is HappyInboundImage => attachment !== undefined,
                ),
                remoteMessageId: happyRemoteMessageId(message.id),
                selection: {
                    ...(incoming.selection.effort === undefined
                        ? {}
                        : { effort: incoming.selection.effort }),
                    ...(incoming.selection.modelId === undefined
                        ? {}
                        : { modelId: incoming.selection.modelId }),
                    ...(isAgentPermissionMode(permissionMode)
                        ? { permissionMode: normalizePermissionMode(permissionMode) }
                        : {}),
                    ...(incoming.selection.providerId === undefined
                        ? {}
                        : { providerId: incoming.selection.providerId }),
                    ...(incoming.selection.serviceTier === undefined
                        ? {}
                        : { serviceTier: incoming.selection.serviceTier }),
                },
                text: incoming.text,
                ...(incoming.content === undefined ? {} : { content: incoming.content }),
            });
        } catch (error) {
            if (!(error instanceof HappyMessageRefused)) throw error;
            // Nothing about this message will ever work, so saying why is the whole answer.
            // Leaving it unacknowledged would only have Happy redeliver it forever, and every
            // message queued behind it would wait on one this daemon can never take.
            await this.#reportRefusal(message, error.message);
        }
        return true;
    }

    /** Tells the phone, in the conversation, why a message of theirs went nowhere. */
    async #reportRefusal(message: HappyRemoteMessage, text: string): Promise<void> {
        const id = `refused:${message.id}`;
        const payload: HappySessionProtocolMessage = {
            content: {
                ev: { t: "user-message-rejected", ref: message.id, reason: text },
                id,
                role: "agent",
                time: Date.now(),
            },
            localId: `rig:${id}`,
            meta: { sentFrom: "rig" },
            role: "session",
        };
        await this.#options.context.inTx(async (txCtx) => {
            await this.#options.sync.enqueue(
                txCtx,
                this.#options.agentId,
                [{ localId: payload.localId, payload }],
                Date.now(),
            );
        });
        this.kick();
    }

    async #downloadAttachment(
        state: HappySyncSession,
        attachment: { mimeType?: string; ref: string; size: number },
    ): Promise<HappyInboundImage | undefined> {
        const mimeType = attachment.mimeType ?? "image/jpeg";
        // Happy Agent can put a picture in front of a model; it cannot do that with a spreadsheet.
        if (!mimeType.startsWith("image/")) return undefined;
        const decrypted = await this.#downloadAttachmentBytes(state, attachment);
        if (decrypted === undefined) return undefined;
        return { data: Buffer.from(decrypted).toString("base64"), mimeType };
    }

    /**
     * Reads one attachment the phone put in this session's store, and decrypts it with the
     * session's own key. A picture travelling with a message and a picture meant for the bot's
     * face are stored the same way, so both are read here.
     */
    async #downloadAttachmentBytes(
        state: HappySyncSession,
        attachment: { ref: string; size: number },
    ): Promise<Uint8Array | undefined> {
        if (attachment.size < 0 || attachment.size > MAX_HAPPY_ATTACHMENT_BYTES) return undefined;
        const remoteSessionId = state.remoteSessionId;
        if (remoteSessionId === undefined) return undefined;
        const response = await this.#request(
            `${this.#options.configuration.serverUrl}/v1/sessions/${encodeURIComponent(remoteSessionId)}/attachments/request-download`,
            { body: JSON.stringify({ ref: attachment.ref }), method: "POST" },
        );
        const body: unknown = await response.json();
        if (!Value.Check(downloadSchema, body)) return undefined;
        const sameServer =
            new URL(body.downloadUrl).origin ===
            new URL(this.#options.configuration.serverUrl).origin;
        const download = await (this.#options.fetch ?? fetch)(body.downloadUrl, {
            ...(sameServer
                ? {
                      headers: {
                          Authorization: `Bearer ${this.#options.configuration.credentials.token}`,
                      },
                  }
                : {}),
            signal: this.#signal(),
        });
        if (!download.ok) return undefined;
        // The body is refused by its declared length before it is read, so a store answering
        // with something far larger than any attachment is not buffered whole to be measured.
        const declared = Number(download.headers.get("content-length") ?? "0");
        if (Number.isFinite(declared) && declared > MAX_HAPPY_ATTACHMENT_BYTES + 64) {
            return undefined;
        }
        const encrypted = new Uint8Array(await download.arrayBuffer());
        if (encrypted.length > MAX_HAPPY_ATTACHMENT_BYTES + 64) return undefined;
        const decrypted = decryptHappyBlob({
            bundle: encrypted,
            encryptionKey: decodeKey(state.encryptionKeyBase64),
            encryptionVariant: state.encryptionVariant,
        });
        if (decrypted === undefined || decrypted.length > MAX_HAPPY_ATTACHMENT_BYTES) {
            return undefined;
        }
        return decrypted;
    }

    /**
     * Puts a picture the phone uploaded onto this session's bot.
     *
     * The phone uploads the face it painted the same way it uploads a picture for a message, then
     * asks for it to be worn. A download that comes back empty is said so, not swallowed: the
     * phone is waiting to know whether the bot has its face.
     */
    async #setAvatar(state: HappySyncSession, request: HappySetAvatarRequest): Promise<void> {
        // Called on `operations`, never lifted off it. Every operation here is a
        // method of the connection and reaches its own private fields, so a bare
        // call has no receiver: the phone was told "undefined is not an object
        // (evaluating 'this.#i')" — the minified name of the bot catalog — for
        // every face it ever tried to put on a bot.
        const operations = this.#options.operations;
        if (operations.setSessionAvatar === undefined) {
            throw new Error("This session cannot be given a picture.");
        }
        const bytes = await this.#downloadAttachmentBytes(state, request);
        if (bytes === undefined) throw new Error("Happy Agent could not read that picture.");
        await operations.setSessionAvatar(
            this.#options.context,
            this.#options.agentId,
            bytes,
            request.mimeType,
        );
        this.kick();
    }

    async #handleRpcRequest(
        remoteSessionId: string,
        request: unknown,
        callback: (response: string) => void,
    ): Promise<void> {
        const { sync, context, agentId, sessionId, operations } = this.#options;
        const state = await sync.readSession(context, agentId);
        if (state === undefined) {
            callback("");
            return;
        }
        let answer: unknown;
        const validRequest = Value.Check(rpcRequestSchema, request);
        const workspaceRead =
            validRequest &&
            (request.method === `${remoteSessionId}:gitState` ||
                request.method === `${remoteSessionId}:readFile` ||
                request.method === `${remoteSessionId}:readFileAtRevision`);
        try {
            if (this.#archiving) {
                answer = workspaceRead
                    ? { success: false, code: "missing", error: "This session has ended." }
                    : { error: "This session has ended." };
            } else if (!validRequest) {
                answer = { error: "Invalid request" };
            } else {
                const prefix = `${remoteSessionId}:`;
                const params = this.#decode(state, request.params);
                answer = request.method.startsWith(prefix)
                    ? await handleHappySessionRpc({
                          abort: () => operations.abort(context, agentId),
                          answerQuestion: (requestId, answers) =>
                              this.#answerQuestion(requestId, answers),
                          archive: () => operations.archiveSession(context, sessionId),
                          ...(operations.leaveTask === undefined
                              ? {}
                              : { leaveTask: () => operations.leaveTask!(context, agentId) }),
                          cancelQuestion: (requestId) => this.#cancelQuestion(requestId),
                          gitState: () => operations.gitState(context, agentId),
                          readFile: (input) => operations.readFile(context, agentId, input),
                          readFileAtRevision: (input) =>
                              operations.readFileAtRevision(context, agentId, input),
                          setAvatar: (input) => this.#setAvatar(state, input),
                          method: request.method.slice(prefix.length),
                          params,
                      })
                    : { error: "Invalid request" };
            }
        } catch (error) {
            answer = workspaceRead
                ? happyReadFailure(error)
                : { error: error instanceof Error ? error.message : "The request failed." };
        }
        if (Buffer.byteLength(JSON.stringify(answer)) > HAPPY_RPC_MAX_JSON_BYTES) {
            answer = {
                success: false,
                code: "too_large",
                error: "This preview is too large for the phone. Open the workspace on your computer.",
            };
        }
        callback(this.#encode(state, answer));
    }

    /**
     * Records an answer that came from the phone.
     *
     * The host validates the answer and refuses a malformed one, so the question
     * is remembered as settled only once it has actually been accepted. A refusal
     * goes back to the phone with the prompt still on screen.
     */
    async #answerQuestion(requestId: string, answers: Record<string, unknown>): Promise<void> {
        const request = await this.#pendingQuestion(requestId);
        if (request === undefined) return;
        const createdAt = this.#firstSeen(requestId);
        await this.#options.operations.answerQuestion(
            this.#options.context,
            this.#options.agentId,
            requestId,
            answers,
        );
        rememberHappyResolvedCommunication(this.#completedQuestions, requestId, {
            // Echoed back so every phone shows the same answer, including one
            // that is only now catching up with it.
            answers,
            communication: toHappyCommunication(request, createdAt),
            completedAt: Date.now(),
            status: "answered",
        });
        this.#questionFirstSeen.delete(requestId);
        this.kick();
    }

    async #cancelQuestion(requestId: string): Promise<void> {
        const request = await this.#pendingQuestion(requestId);
        if (request === undefined) return;
        const createdAt = this.#firstSeen(requestId);
        await this.#options.operations.cancelQuestion(
            this.#options.context,
            this.#options.agentId,
            requestId,
        );
        rememberHappyResolvedCommunication(this.#completedQuestions, requestId, {
            communication: toHappyCommunication(request, createdAt),
            completedAt: Date.now(),
            status: "cancelled",
        });
        this.#questionFirstSeen.delete(requestId);
        this.kick();
    }

    async #pendingQuestion(requestId: string): Promise<UserInputRequest | undefined> {
        const pending = await this.#options.operations.pendingQuestions(
            this.#options.context,
            this.#options.agentId,
        );
        return pending.find((request) => request.id === requestId);
    }

    async #syncMetadata(state: HappySyncSession, snapshot: HappySessionSnapshot): Promise<void> {
        if (this.#socket?.connected === false || this.#metadataVersion === undefined) return;
        let rigMetadata = this.#metadataFor(snapshot);
        let metadata = composeSessionMetadata(this.#metadataBase, rigMetadata);
        if (this.#lastMetadata !== undefined && Value.Equal(metadata, this.#lastMetadata)) return;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const answer = await this.#emitWithAck("update-metadata", {
                expectedVersion: this.#metadataVersion,
                metadata: this.#encode(state, metadata),
                sid: state.remoteSessionId,
            });
            if (!Value.Check(acknowledgementSchema, answer)) {
                throw new Error("Happy returned a metadata answer Happy Agent could not read.");
            }
            if (answer.result === "success" && answer.version !== undefined) {
                this.#metadataVersion = answer.version;
                this.#lastMetadata = metadata;
                this.#metadataBase = metadata;
                return;
            }
            // Somebody else wrote first. Take their version, put Happy Agent's own facts
            // back on top of it, and try again.
            if (answer.result === "version-mismatch" && answer.version !== undefined) {
                if (answer.metadata === undefined) {
                    throw new Error("Happy reported a metadata conflict without the metadata.");
                }
                const latest = this.#decode(state, answer.metadata);
                if (!Value.Check(recordSchema, latest)) {
                    throw new Error("Happy returned metadata Happy Agent could not read.");
                }
                if (!this.#metadataOnlyArchive) await this.#applyRemoteComposerState(latest);
                this.#metadataVersion = answer.version;
                this.#metadataBase = latest;
                rigMetadata = this.#metadataFor(
                    this.#metadataOnlyArchive ? snapshot : await this.#session(),
                );
                metadata = composeSessionMetadata(latest, rigMetadata);
                continue;
            }
            throw new Error("Happy refused the metadata update.");
        }
        throw new Error("Happy metadata kept changing underneath Happy Agent.");
    }

    /** Takes the newest metadata broadcast before this daemon writes its own projection back. */
    async #applyPendingMetadata(state: HappySyncSession): Promise<void> {
        const pending = this.#pendingMetadataUpdate;
        if (pending === undefined) return;
        this.#pendingMetadataUpdate = undefined;
        if (this.#metadataVersion !== undefined && pending.version <= this.#metadataVersion) return;
        const latest = this.#decode(state, pending.value);
        if (!Value.Check(recordSchema, latest)) {
            throw new Error("Happy returned metadata Happy Agent could not read.");
        }
        await this.#applyRemoteComposerState(latest);
        this.#metadataVersion = pending.version;
        this.#metadataBase = latest;
        this.#lastMetadata = latest;
    }

    /** Only drafts are client-writable; lastMode is derived from accepted messages. */
    async #applyRemoteComposerState(latest: Record<string, unknown>): Promise<void> {
        if (this.#archiving) return;
        const draft = { value: latest.draft, updatedAt: latest.draftUpdatedAt };
        if (!Value.Check(happyComposerDraftSnapshotSchema, draft) || draft.updatedAt === null) {
            this.#options.context.log.debug("Happy ignored a composer draft it could not read.", {
                agentId: this.#options.agentId,
                updatedAt: draft.updatedAt,
            });
            return;
        }
        await this.#options.operations.saveDraft(
            this.#options.context,
            this.#options.agentId,
            draft,
        );
    }

    /**
     * Publishes what this session is waiting to be told.
     *
     * Without this, a session that asks a question simply stops with nothing on
     * the phone to explain why.
     */
    async #syncAgentState(state: HappySyncSession, snapshot: HappySessionSnapshot): Promise<void> {
        if (this.#socket?.connected === false || this.#agentStateVersion === undefined) return;
        const pending = await this.#options.operations.pendingQuestions(
            this.#options.context,
            this.#options.agentId,
        );
        const pendingIds = new Set(pending.map((request) => request.id));
        for (const requestId of this.#questionFirstSeen.keys()) {
            if (!pendingIds.has(requestId)) this.#questionFirstSeen.delete(requestId);
        }
        for (const requestId of this.#questionsAnnounced) {
            if (!pendingIds.has(requestId)) this.#questionsAnnounced.delete(requestId);
        }
        const agentState = createHappyAgentState({
            completed: this.#completedQuestions,
            createdAt: (requestId) => this.#firstSeen(requestId),
            pending,
            usage: this.#options.operations.providerUsage(snapshot.providerId),
        });
        const serialized = happyAgentStateContent(agentState);
        if (serialized === this.#lastAgentState) {
            this.#announceQuestions(state, pending);
            return;
        }
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const answer = await this.#emitWithAck("update-state", {
                agentState: agentState === null ? null : this.#encode(state, agentState),
                expectedVersion: this.#agentStateVersion,
                sid: state.remoteSessionId,
            });
            if (!Value.Check(acknowledgementSchema, answer)) {
                throw new Error("Happy returned an agent state answer Happy Agent could not read.");
            }
            if (answer.result === "success" && answer.version !== undefined) {
                this.#agentStateVersion = answer.version;
                this.#lastAgentState = serialized;
                this.#announceQuestions(state, pending);
                return;
            }
            // Happy owns the version, not the contents: Happy Agent is the only writer
            // of question state, so take the version and publish again.
            if (answer.result === "version-mismatch" && answer.version !== undefined) {
                this.#agentStateVersion = answer.version;
                continue;
            }
            throw new Error("Happy refused the agent state update.");
        }
        throw new Error("Happy agent state kept changing underneath Happy Agent.");
    }

    /** When a question was first published, held still so it does not republish forever. */
    #firstSeen(requestId: string): number {
        const existing = this.#questionFirstSeen.get(requestId);
        if (existing !== undefined) return existing;
        const now = Date.now();
        this.#questionFirstSeen.set(requestId, now);
        return now;
    }

    /**
     * Treats the questions Happy already holds as announced, so a restart or a reattached
     * session does not notify the phone again about a question it was already told of.
     */
    #rememberAnnouncedQuestions(state: HappySyncSession, agentState: string): void {
        let published: unknown;
        try {
            published = this.#decode(state, agentState);
        } catch {
            return;
        }
        if (!Value.Check(publishedQuestionsSchema, published)) return;
        for (const requestId of Object.keys(published.communications)) {
            this.#questionsAnnounced.add(requestId);
        }
    }

    /**
     * Asks Happy to notify the phone about each question just published, once.
     *
     * Publishing a question only reaches a phone that has the session open; this push is what
     * reaches one in a pocket. Happy skips it while the person is looking at an app. The text
     * names no session or question: Happy reads it in the clear, unlike everything else here.
     */
    #announceQuestions(state: HappySyncSession, pending: readonly UserInputRequest[]): void {
        const remoteSessionId = state.remoteSessionId;
        if (remoteSessionId === undefined || this.#archiving) return;
        for (const request of pending) {
            if (this.#questionsAnnounced.has(request.id)) continue;
            this.#questionsAnnounced.add(request.id);
            const copy = request.permissionRequest === undefined ? QUESTION_PUSH : PERMISSION_PUSH;
            // Best effort, and never retried: a missed push must not hold up the session.
            void this.#request(
                `${this.#options.configuration.serverUrl}/v1/sessions/${encodeURIComponent(remoteSessionId)}/push-event`,
                { body: JSON.stringify(copy), method: "POST" },
            )
                .then((response) => response.body?.cancel())
                .catch((error: unknown) => {
                    this.#options.context.log.debug(
                        "Happy did not send a push for a question.",
                        { agentId: this.#options.agentId },
                        error,
                    );
                });
        }
    }

    #sendKeepAlive(remoteSessionId: string, snapshot: HappySessionSnapshot): void {
        if (this.#archiving) return;
        this.#socket?.emit("session-alive", {
            sid: remoteSessionId,
            thinking: snapshot.working,
            time: Date.now(),
        });
    }

    async #sendSessionEnd(): Promise<void> {
        if (this.#sentSessionEnd || this.#socket === undefined) return;
        const remoteSessionId = await this.#remoteSessionId();
        if (remoteSessionId === undefined) return;
        this.#sentSessionEnd = true;
        this.#socket.emit("session-end", { sid: remoteSessionId, time: Date.now() });
    }

    async #remoteSessionId(): Promise<string | undefined> {
        const state = await this.#options.sync.readSession(
            this.#options.context,
            this.#options.agentId,
        );
        return state?.remoteSessionId;
    }

    async #metadata(): Promise<Record<string, unknown>> {
        return this.#metadataFor(await this.#session());
    }

    #metadataFor(session: HappySessionSnapshot): Record<string, unknown> {
        this.#taskSession = session.task !== undefined;
        if (session.title !== this.#summaryTitle) {
            this.#summaryTitle = session.title;
            this.#summaryUpdatedAt = Date.now();
        }
        return {
            ...createHappySessionMetadata({
                configuration: this.#options.configuration,
                models: this.#options.operations.models(),
                session,
                summaryUpdatedAt: this.#summaryUpdatedAt,
                version: this.#options.version,
            }),
            ...(this.#archiving || session.archived
                ? {
                      archiveReason: "The session was ended in Happy Agent.",
                      archivedBy: "rig",
                      lifecycleState: "archived",
                      // Relay echoes must not turn this one transition into a
                      // new metadata write on every pass through the sync loop.
                      lifecycleStateSince: (this.#archiveStartedAt ??= Date.now()),
                  }
                : session.bot === undefined && session.task === undefined
                  ? {}
                  : { lifecycleState: "active" }),
        } as Record<string, unknown>;
    }

    async #session(): Promise<HappySessionSnapshot> {
        const session = await this.#options.operations.session(
            this.#options.context,
            this.#options.agentId,
        );
        if (session === undefined) throw new Error("The session Happy is publishing has gone.");
        return session;
    }

    #emitWithAck(event: string, value: unknown): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const socket = this.#socket;
            if (socket === undefined || socket.connected === false) {
                reject(new Error("Happy is not connected."));
                return;
            }
            const finish = (settle: () => void) => {
                clearTimeout(timer);
                this.#closeController.signal.removeEventListener("abort", onAbort);
                this.#unanswered.delete(onDisconnect);
                settle();
            };
            const onAbort = () => finish(() => reject(new Error("Happy synchronization stopped.")));
            const onDisconnect = () =>
                finish(() => reject(new Error("Happy disconnected before answering.")));
            this.#unanswered.add(onDisconnect);
            const timer = setTimeout(
                () => finish(() => reject(new Error("Happy did not answer in time."))),
                HTTP_TIMEOUT_MS,
            );
            timer.unref();
            this.#closeController.signal.addEventListener("abort", onAbort, { once: true });
            socket.emit(event, value, (answer: unknown) => finish(() => resolve(answer)));
        });
    }

    async #request(
        url: string,
        init: RequestInit = {},
        messageSessionId?: string,
    ): Promise<Response> {
        const response = await (this.#options.fetch ?? fetch)(url, {
            ...init,
            headers: {
                Authorization: `Bearer ${this.#options.configuration.credentials.token}`,
                "Content-Type": "application/json",
                "X-Happy-Client": `rig/${this.#options.version}`,
                ...init.headers,
            },
            signal: this.#signal(),
        });
        if (!response.ok) {
            // The explicit argument is supplied only by the GET/POST session-message routes.
            // A missing attachment, archive route, proxy, or an untyped 404 is not a lost binding.
            if (response.status === 404 && messageSessionId !== undefined) {
                const body = await readMissingSessionError(response);
                if (Value.Check(missingSessionSchema, body))
                    throw new HappyRemoteSessionMissing(messageSessionId);
            }
            throw new Error(`Happy answered with HTTP ${String(response.status)}.`);
        }
        return response;
    }

    #signal(): AbortSignal {
        return AbortSignal.any([
            AbortSignal.timeout(HTTP_TIMEOUT_MS),
            this.#closeController.signal,
            this.#remoteController.signal,
        ]);
    }

    #encode(state: HappySyncSession, value: unknown): string {
        return Buffer.from(
            encryptHappyPayload(
                decodeKey(state.encryptionKeyBase64),
                state.encryptionVariant,
                value,
            ),
        ).toString("base64");
    }

    #decode(state: HappySyncSession, value: string): unknown {
        return decryptHappyPayload(
            decodeKey(state.encryptionKeyBase64),
            state.encryptionVariant,
            new Uint8Array(Buffer.from(value, "base64")),
        );
    }

    #scheduleRetry(): void {
        if (
            this.#closed ||
            this.#archiving ||
            this.#sessionRecovery === "paused" ||
            this.#retryTimer !== undefined
        )
            return;
        this.#retryTimer = setTimeout(() => {
            this.#retryTimer = undefined;
            this.kick();
        }, RETRY_DELAY_MS);
        this.#retryTimer.unref();
    }

    #clearRetry(): void {
        if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer);
        this.#retryTimer = undefined;
    }
}

function decodeKey(value: string): Uint8Array {
    return new Uint8Array(Buffer.from(value, "base64"));
}

/** A proxy's arbitrarily large error page must not become an unbounded JSON read. */
async function readMissingSessionError(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (reader === undefined) return undefined;
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > MAX_MISSING_SESSION_ERROR_BYTES) return undefined;
            chunks.push(next.value);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
        return undefined;
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

/**
 * Puts this daemon's facts on top of whatever else the session metadata carries.
 *
 * `activity` is dropped rather than kept, because an older Happy Agent wrote a shape the phone
 * reserves for its own counters, and one key of the wrong shape fails the phone's whole metadata
 * parse. `git` and `lastMeaningfulMessageAt` are also daemon-owned: keeping older values when local
 * history and user input have none would make an empty session sort as though it still had that
 * activity, or show a diff the checkout no longer has. The immediately superseded field name is
 * removed instead of leaking into metadata.
 */
function composeSessionMetadata(
    base: Record<string, unknown>,
    rigMetadata: Record<string, unknown>,
): Record<string, unknown> {
    const composed = { ...base, ...rigMetadata };
    if (rigMetadata.bot === undefined) delete composed.bot;
    if (rigMetadata.task === undefined) delete composed.task;
    if (rigMetadata.bot !== undefined || rigMetadata.task !== undefined) {
        delete composed.project;
        delete composed.workspace;
        delete composed.git;
        delete composed.gitBranch;
        if (rigMetadata.lifecycleState === "active") {
            delete composed.archivedBy;
            delete composed.archiveReason;
            delete composed.lifecycleStateSince;
        }
    }
    // `activity` and its timestamp are dropped rather than merged forward: an older Happy Agent
    // wrote a shape the phone reserves for its own counters, and one key of the wrong shape fails
    // the phone's whole metadata parse. The rest are picker writes from older phone builds and
    // fields Happy Agent no longer publishes; the deprecated display mirrors it still publishes
    // are overwritten by `rigMetadata` above.
    for (const key of [
        "activity",
        "lastUserOrAgentTextMessageAt",
        "happy",
        "modelMode",
        "effortLevel",
        "model",
        "reasoning",
        "thoughtLevels",
    ])
        delete composed[key];
    if (rigMetadata.git === undefined) delete composed.git;
    if (rigMetadata.lastMeaningfulMessageAt === undefined) {
        delete composed.lastMeaningfulMessageAt;
    }
    return composed;
}
