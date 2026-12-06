import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    createHappySyncDatabase,
    encryptHappyBlob,
    encryptHappyPayload,
    decryptHappyPayload,
    happySessionTag,
    HappyMessageRefused,
    HappySessionClient,
    happySyncMigrations,
} from "../../sources/happy/index.js";
import type {
    HappyConnectionConfiguration,
    HappySessionOperations,
    HappyInboundMessage,
    HappyModel,
    HappySessionSnapshot,
    HappySocket,
    HappySyncDatabase,
} from "../../sources/happy/index.js";
import type { UserInputRequest } from "../../sources/userInput/index.js";
import { moduleDatabase, type ModuleDatabase } from "../support/moduleDatabase.js";
import { createHappyAccountFingerprint } from "../../sources/happy/credentials/createHappyAccountFingerprint.js";

const AGENT_ID = "agent-1";
const SESSION_ID = "session-1";
const SERVER = "https://api.happy.example";
const KEY = Buffer.alloc(32, 7).toString("base64");
/** The key a replaced session is given. */
const REPLACEMENT_KEY = Buffer.alloc(32, 8).toString("base64");

const CONFIGURATION: HappyConnectionConfiguration = {
    credentialFingerprint: "credential-fingerprint",
    credentials: { encryption: { secret: new Uint8Array(32), type: "legacy" }, token: "token" },
    credentialsPath: "/tmp/happy/access.key",
    happyHome: "/tmp/happy",
    imported: false,
    machineId: "machine-1",
    serverUrl: SERVER,
};

const MODELS: readonly HappyModel[] = [
    {
        defaultEffort: "medium",
        effortLevels: ["low", "medium", "high"],
        id: "gpt-5.6-sol",
        name: "GPT-5.6 Sol",
        providerId: "codex",
        providerType: "codex",
        serviceTiers: [],
    },
    {
        defaultEffort: "high",
        effortLevels: ["high"],
        id: "anthropic/opus-5",
        name: "Opus 5",
        providerId: "claude",
        providerType: "claude",
        serviceTiers: [],
    },
];

/** The mode a composer edit made on the phone carries. */
const PHONE_MODE = {
    effort: "high",
    modelId: "anthropic/opus-5",
    permissionMode: "read_only" as const,
    providerId: "claude",
    serviceTier: null,
};

function encode(value: unknown): string {
    return Buffer.from(
        encryptHappyPayload(new Uint8Array(Buffer.from(KEY, "base64")), "legacy", value),
    ).toString("base64");
}

function decode(value: string): unknown {
    return decryptHappyPayload(
        new Uint8Array(Buffer.from(KEY, "base64")),
        "legacy",
        new Uint8Array(Buffer.from(value, "base64")),
    );
}

/** The same value with every object's keys in reverse order, as another client would write it. */
function inAnotherKeyOrder(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(inAnotherKeyOrder);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
        Object.entries(value)
            .reverse()
            .map(([key, entry]) => [key, inAnotherKeyOrder(entry)]),
    );
}

/** An acknowledgement the server never sends, as when the connection drops first. */
const UNANSWERED = Symbol("unanswered");

/** A socket that records what was emitted and lets a test play the server's part. */
class FakeSocket implements HappySocket {
    connected = true;
    readonly emitted: { event: string; value: unknown }[] = [];
    readonly #listeners = new Map<string, (...values: any[]) => void>();
    /** What the next acknowledged emit answers with, in the order they are asked for. */
    acknowledgements: unknown[] = [];

    connect(): void {
        this.connected = true;
        this.#listeners.get("connect")?.();
    }

    disconnect(): void {
        this.connected = false;
    }

    reconnect(): void {
        this.connected = true;
        this.#listeners.get("connect")?.();
    }

    /** Plays the connection dropping on its own, losing every answer still owed. */
    drop(): void {
        this.connected = false;
        this.#listeners.get("disconnect")?.();
    }

    emit(event: string, ...values: unknown[]): void {
        this.emitted.push({ event, value: values[0] });
        const callback = values[1];
        if (typeof callback === "function") {
            const answer = this.acknowledgements.shift() ?? { result: "success", version: 1 };
            if (answer !== UNANSWERED) (callback as (answer: unknown) => void)(answer);
        }
    }

    on(event: string, listener: (...values: any[]) => void): void {
        this.#listeners.set(event, listener);
    }

    /** Plays the server asking this session to do something. */
    async rpc(method: string, params: unknown): Promise<unknown> {
        const listener = this.#listeners.get("rpc-request");
        if (listener === undefined) throw new Error("The client registered no RPC listener.");
        return await new Promise((resolve) => {
            listener({ method, params: encode(params) }, (answer: string) => {
                resolve(answer === "" ? undefined : decode(answer));
            });
        });
    }

    /** Plays the server saying there is something new. */
    update(value?: unknown): void {
        this.#listeners.get("update")?.(value);
    }

    emittedValues(event: string): unknown[] {
        return this.emitted.filter((one) => one.event === event).map((one) => one.value);
    }
}

interface Call {
    readonly kind: string;
    readonly detail: unknown;
}

function fakeOperations(overrides: Partial<HappySessionOperations> = {}): {
    calls: Call[];
    operations: HappySessionOperations;
    pending: UserInputRequest[];
    snapshot: HappySessionSnapshot;
} {
    const calls: Call[] = [];
    const pending: UserInputRequest[] = [];
    const snapshot: HappySessionSnapshot = {
        agentId: AGENT_ID,
        archived: false,
        cwd: "/home/steve/projects/rig",
        draft: { updatedAt: null, value: null },
        lastMode: null,
        modelId: "gpt-5.6-sol",
        permissionMode: "auto",
        projectName: "rig",
        providerId: "codex",
        providerType: "codex",
        sessionId: SESSION_ID,
        status: "running",
        title: "A session",
        tools: [],
        working: false,
    };
    const operations: HappySessionOperations = {
        gitState: async () => ({
            success: false,
            code: "unavailable",
            error: "Git is unavailable.",
        }),
        readFile: async (_ctx, agentId, request) => {
            calls.push({ kind: "readFile", detail: { agentId, ...request } });
            return { success: true, content: "", hash: "0".repeat(64) };
        },
        readFileAtRevision: async (_ctx, agentId, request) => {
            calls.push({ kind: "readFileAtRevision", detail: { agentId, ...request } });
            return { success: true, content: "" };
        },
        abort: async () => {
            calls.push({ detail: undefined, kind: "abort" });
        },
        answerQuestion: async (_ctx, _agentId, requestId, answers) => {
            calls.push({ detail: { answers, requestId }, kind: "answer" });
        },
        archiveSession: async (_ctx, sessionId) => {
            calls.push({ detail: sessionId, kind: "archive" });
        },
        cancelQuestion: async (_ctx, _agentId, requestId) => {
            calls.push({ detail: requestId, kind: "cancel" });
        },
        models: () => MODELS,
        pendingQuestions: async () => pending,
        providerUsage: () => null,
        replaceRemoteSession: async (ctx, agentId) => {
            calls.push({ detail: agentId, kind: "replaceRemoteSession" });
            const existing = await sync.readSession(ctx, agentId);
            if (existing === undefined) return;
            await sync.removeSession(ctx, agentId);
            await sync.ensureSession(
                ctx,
                {
                    agentId,
                    credentialFingerprint: existing.credentialFingerprint,
                    encryptionKeyBase64: REPLACEMENT_KEY,
                    encryptionVariant: existing.encryptionVariant,
                    sessionId: existing.sessionId,
                },
                Date.now(),
            );
        },
        saveDraft: async (_ctx, _agentId, draft) => {
            calls.push({ detail: draft, kind: "saveDraft" });
            if (draft.updatedAt !== null && draft.updatedAt >= (snapshot.draft.updatedAt ?? -1)) {
                Object.assign(snapshot, { draft });
            }
        },
        session: async () => snapshot,
        submit: async (_ctx, _agentId, message) => {
            calls.push({ detail: message, kind: "submit" });
        },
        ...overrides,
    };
    return { calls, operations, pending, snapshot };
}

/** A stand-in for Happy's HTTP API that answers exactly what a test tells it to. */
function fakeServer(options: { avatars?: boolean } = {}) {
    const requests: { body: unknown; method: string; url: string }[] = [];
    let remoteMessages: unknown[] = [];
    /** Encrypted attachments the phone has put in the session's store, by ref. */
    const attachments = new Map<string, Uint8Array>();
    const handler = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init.method ?? "GET";
        const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
        requests.push({ body, method, url });
        if (url.endsWith("/attachments/request-download") && method === "POST") {
            // Happy hands out a download address for any ref; the store answers for whether the
            // bytes are there.
            const ref = (body as { ref: string }).ref;
            return Response.json({ downloadUrl: `${SERVER}/download/${encodeURIComponent(ref)}` });
        }
        if (url.includes("/download/")) {
            const ref = decodeURIComponent(
                url.slice(url.indexOf("/download/") + "/download/".length),
            );
            const bytes = attachments.get(ref);
            if (bytes === undefined) return new Response(null, { status: 404 });
            return new Response(bytes);
        }
        if (url.endsWith("/v1/sessions") && method === "POST") {
            return Response.json({
                session: {
                    id: "remote-1",
                    metadataVersion: 4,
                    ...(options.avatars ? { avatar: null } : {}),
                },
            });
        }
        if (url.endsWith("/avatar/request-upload"))
            return Response.json({
                ref: "sessions/remote-1/avatar/a.enc",
                method: "PUT",
                uploadUrl: `${SERVER}/upload-avatar`,
            });
        if (url.endsWith("/avatar"))
            return Response.json({ avatar: method === "DELETE" ? null : { ...body, version: 1 } });
        if (url.includes("/messages") && method === "POST") {
            return Response.json({ ok: true });
        }
        if (url.includes("/messages")) {
            const page = { hasMore: false, messages: remoteMessages };
            remoteMessages = [];
            return Response.json(page);
        }
        if (url.endsWith("/archive")) return Response.json({ ok: true });
        return Response.json({});
    };
    return {
        fetch: handler as unknown as typeof fetch,
        requests,
        /** Plays the phone having uploaded one attachment, encrypted with the session's key. */
        attach: (ref: string, bytes: Uint8Array) => {
            attachments.set(
                ref,
                encryptHappyBlob({
                    bytes,
                    encryptionKey: new Uint8Array(Buffer.from(KEY, "base64")),
                    encryptionVariant: "legacy",
                }),
            );
        },
        deliver: (messages: unknown[]) => {
            remoteMessages = messages;
        },
        posted: (fragment: string) =>
            requests.filter((one) => one.method === "POST" && one.url.includes(fragment)),
    };
}

function remoteMessage(seq: number, id: string, payload: unknown): Record<string, unknown> {
    return {
        content: { c: encode(payload), t: "encrypted" },
        createdAt: 1_000,
        id,
        localId: null,
        seq,
        updatedAt: 1_000,
    };
}

let store: ModuleDatabase;
let sync: HappySyncDatabase;

beforeEach(async () => {
    store = moduleDatabase(happySyncMigrations, "happy-session-client");
    await store.ready;
    sync = createHappySyncDatabase();
    await sync.ensureSession(
        store.context,
        {
            agentId: AGENT_ID,
            credentialFingerprint: createHappyAccountFingerprint(
                CONFIGURATION.credentials,
                CONFIGURATION.serverUrl,
            ),
            encryptionKeyBase64: KEY,
            encryptionVariant: "legacy",
            sessionId: SESSION_ID,
        },
        1_000,
    );
});

afterEach(() => {
    store.close();
});

function client(options: {
    operations: HappySessionOperations;
    projectId?: () => Promise<string | undefined>;
    server: ReturnType<typeof fakeServer>;
    socket: FakeSocket;
}): HappySessionClient {
    return new HappySessionClient({
        agentId: AGENT_ID,
        configuration: CONFIGURATION,
        context: store.context,
        fetch: options.server.fetch,
        operations: options.operations,
        ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
        sessionId: SESSION_ID,
        socket: () => options.socket,
        sync,
        version: "1.2.3",
    });
}

describe("keeping one session in step with Happy", () => {
    it("caps artwork backoff without polling chat and resets it for a new bot revision", async () => {
        const server = fakeServer({ avatars: true });
        const { operations, snapshot } = fakeOperations();
        const read = vi.fn(async () => {
            throw new Error("Picture unavailable");
        });
        let version = 1;
        const session = client({
            server,
            socket: new FakeSocket(),
            operations: {
                ...operations,
                sessionAvatarAsset: read,
                session: async () => ({
                    ...snapshot,
                    avatarVersion: version,
                    bot: {
                        id: "b",
                        name: "Assistant",
                        username: "assistant",
                        workspaceId: "w",
                        orderKey: "1",
                        systemKey: null,
                    },
                }),
            },
        });
        vi.useFakeTimers();
        try {
            await session.settle();
            const chatRequests = server.requests.length;
            for (const [index, delay] of [2_000, 4_000, 8_000, 16_000, 32_000].entries()) {
                await vi.advanceTimersByTimeAsync(delay - 1);
                expect(read).toHaveBeenCalledTimes(index + 1);
                await vi.advanceTimersByTimeAsync(1);
                expect(read).toHaveBeenCalledTimes(index + 2);
            }
            await vi.advanceTimersByTimeAsync(120_000);
            expect(read).toHaveBeenCalledTimes(6);
            expect(server.requests).toHaveLength(chatRequests);
            version++;
            await session.settle();
            expect(read).toHaveBeenCalledTimes(7);
        } finally {
            await session.close();
            vi.useRealTimers();
        }
    });

    it("does not retry failing optional artwork whenever chat synchronizes", async () => {
        const server = fakeServer({ avatars: true });
        const { operations, snapshot } = fakeOperations();
        const read = vi.fn(async () => {
            throw new Error("Missing stored picture");
        });
        const session = client({
            server,
            socket: new FakeSocket(),
            operations: {
                ...operations,
                sessionAvatarAsset: read,
                session: async () => ({
                    ...snapshot,
                    avatarVersion: 1,
                    bot: {
                        id: "b",
                        name: "Assistant",
                        username: "assistant",
                        workspaceId: "w",
                        orderKey: "1",
                        systemKey: null,
                    },
                }),
            },
        });
        try {
            await session.settle();
            await session.settle();
            await session.settle();
            expect(read).toHaveBeenCalledOnce();
        } finally {
            await session.close();
        }
    });

    it("continues publishing session changes while a picture upload is pending", async () => {
        const server = fakeServer({ avatars: true });
        const request = server.fetch;
        let finishUpload!: () => void;
        const uploading = vi.fn();
        server.fetch = (async (url, init) => {
            if (String(url).endsWith("/upload-avatar")) {
                await new Promise<void>((resolve) => {
                    finishUpload = resolve;
                    uploading();
                });
            }
            return await request(url, init);
        }) as typeof fetch;
        const { operations, snapshot } = fakeOperations();
        let name = "Assistant";
        const socket = new FakeSocket();
        const session = client({
            server,
            socket,
            operations: {
                ...operations,
                sessionAvatarAsset: async () => ({
                    bytes: new Uint8Array([1]),
                    contentHash: "a".repeat(64),
                    etag: '"a"',
                    thumbhash: "hash",
                    width: 1,
                    height: 1,
                }),
                session: async () => ({
                    ...snapshot,
                    avatarVersion: 1,
                    bot: {
                        id: "b",
                        name,
                        username: "assistant",
                        workspaceId: "w",
                        orderKey: "1",
                        systemKey: null,
                    },
                }),
            },
        });
        try {
            session.kick();
            await vi.waitFor(() => expect(uploading).toHaveBeenCalledOnce());
            name = "Renamed Assistant";
            session.kick();
            await vi.waitFor(() => {
                const values = socket.emittedValues("update-metadata") as { metadata: string }[];
                expect(values.map((value) => decode(value.metadata))).toContainEqual(
                    expect.objectContaining({ name }),
                );
            });
        } finally {
            finishUpload?.();
            await session.close();
        }
    });

    it("syncs bot artwork without adding a project or placing artwork in session metadata", async () => {
        const server = fakeServer({ avatars: true });
        const { operations, snapshot } = fakeOperations();
        let version = 1;
        let picture = {
            bytes: new Uint8Array([1]),
            contentHash: "a".repeat(64),
            etag: '"a"',
            thumbhash: "hash",
            width: 1,
            height: 1,
        };
        const read = vi.fn(async () => (version === 3 ? null : picture));
        const bot = {
            id: "b",
            name: "Assistant",
            username: "assistant",
            workspaceId: "w",
            orderKey: "1",
            systemKey: null,
        };
        const socket = new FakeSocket();
        const session = client({
            server,
            socket,
            operations: {
                ...operations,
                sessionAvatarAsset: read,
                session: async () => ({ ...snapshot, bot, avatarVersion: version }),
            },
        });
        try {
            await session.settle();
            await session.settle();
            expect(read).toHaveBeenCalledTimes(1);
            expect(
                server.requests.filter(
                    (request) => request.url.endsWith("/avatar") && request.method === "PATCH",
                ),
            ).toHaveLength(1);
            const metadata = decode(
                (server.posted("/v1/sessions")[0]!.body as { metadata: string }).metadata,
            );
            expect(metadata).toMatchObject({ bot });
            expect(metadata).not.toHaveProperty("project");
            expect(metadata).not.toHaveProperty("avatarVersion");
            version = 2;
            picture = { ...picture, contentHash: "b".repeat(64) };
            await session.settle();
            version = 3;
            await session.settle();
            expect(
                server.requests.filter(
                    (request) => request.url.endsWith("/avatar") && request.method === "DELETE",
                ),
            ).toHaveLength(1);
        } finally {
            await session.close();
        }
    });

    it("leaves project sessions and older relays untouched", async () => {
        for (const avatars of [false, true]) {
            const server = fakeServer({ avatars });
            const { operations, snapshot } = fakeOperations();
            const read = vi.fn(async () => null);
            const session = client({
                server,
                socket: new FakeSocket(),
                operations: {
                    ...operations,
                    sessionAvatarAsset: read,
                    session: async () => ({
                        ...snapshot,
                        avatarVersion: 1,
                        ...(avatars
                            ? {}
                            : {
                                  bot: {
                                      id: "b",
                                      name: "Bot",
                                      username: "bot",
                                      workspaceId: "w",
                                      orderKey: "1",
                                      systemKey: null,
                                  },
                              }),
                    }),
                },
            });
            try {
                await session.settle();
                expect(read).not.toHaveBeenCalled();
                expect(server.requests.some((request) => request.url.includes("/avatar"))).toBe(
                    false,
                );
            } finally {
                await session.close();
            }
        }
    });

    it("creates the remote session under the tag that identifies it", async () => {
        const server = fakeServer();
        const socket = new FakeSocket();
        const session = client({ operations: fakeOperations().operations, server, socket });
        await session.settle();

        const created = server.posted("/v1/sessions")[0];
        expect(created?.body).toMatchObject({
            agentState: null,
            tag: happySessionTag(SESSION_ID, KEY),
        });
        expect(await sync.readSession(store.context, AGENT_ID)).toMatchObject({
            remoteSessionId: "remote-1",
        });
        await session.close();
    });

    it("links the idempotent session create to its reconciled project", async () => {
        const server = fakeServer();
        const session = client({
            operations: fakeOperations().operations,
            projectId: async () => "remote-project-1",
            server,
            socket: new FakeSocket(),
        });
        await session.settle();
        expect(server.posted("/v1/sessions")[0]?.body).toMatchObject({
            projectId: "remote-project-1",
        });
        await session.close();
    });

    it("creates it once and reuses it afterwards", async () => {
        const server = fakeServer();
        const session = client({
            operations: fakeOperations().operations,
            server,
            socket: new FakeSocket(),
        });
        await session.settle();
        await session.settle();
        expect(server.posted("/v1/sessions")).toHaveLength(1);
        await session.close();
    });

    it("registers everything the phone may ask of it", async () => {
        const socket = new FakeSocket();
        const session = client({
            operations: fakeOperations().operations,
            server: fakeServer(),
            socket,
        });
        await session.settle();
        expect(socket.emittedValues("rpc-register")).toEqual([
            { method: "remote-1:abort" },
            { method: "remote-1:communication" },
            { method: "remote-1:killSession" },
            { method: "remote-1:gitState" },
            { method: "remote-1:readFile" },
            { method: "remote-1:readFileAtRevision" },
            { method: "remote-1:setAvatar" },
        ]);
        await session.close();
    });

    it("puts a picture the phone uploaded onto the bot behind this session", async () => {
        const socket = new FakeSocket();
        const server = fakeServer({ avatars: true });
        const worn: { agentId: string; bytes: Uint8Array; contentType: string }[] = [];
        const { operations } = fakeOperations({
            setSessionAvatar: async (_ctx, agentId, bytes, contentType) => {
                worn.push({ agentId, bytes, contentType });
            },
        });
        const face = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
        server.attach("sessions/remote-1/attachments/face.png", face);
        const session = client({ operations, server, socket });
        try {
            await session.settle();
            expect(
                await socket.rpc("remote-1:setAvatar", {
                    mimeType: "image/png",
                    ref: "sessions/remote-1/attachments/face.png",
                    size: face.length,
                }),
            ).toEqual({ success: true });
            expect(worn).toEqual([{ agentId: AGENT_ID, bytes: face, contentType: "image/png" }]);
            // The download goes through the same request an attachment for a message uses.
            expect(server.posted("/attachments/request-download")).toHaveLength(1);
        } finally {
            await session.close();
        }
    });

    // The operations object in production is the connection itself, so every
    // operation is a method that reaches the connection's own private fields.
    // Lifting one off the object drops the receiver, and the phone was handed
    // the resulting TypeError verbatim: "undefined is not an object
    // (evaluating 'this.#i')". A plain function stands in for the method
    // everywhere else in this file, which is why nothing here ever noticed.
    it("calls the avatar operation on its owner rather than lifting it off", async () => {
        const socket = new FakeSocket();
        const server = fakeServer({ avatars: true });
        class ConnectionShaped {
            #worn: { agentId: string; contentType: string }[] = [];
            async setSessionAvatar(
                _ctx: unknown,
                agentId: string,
                _bytes: Uint8Array,
                contentType: "image/jpeg" | "image/png" | "image/webp",
            ): Promise<void> {
                this.#worn.push({ agentId, contentType });
            }
            seen(): { agentId: string; contentType: string }[] {
                return this.#worn;
            }
        }
        const owner = new ConnectionShaped();
        const { operations: base } = fakeOperations({});
        for (const [key, value] of Object.entries(base)) {
            if (key !== "setSessionAvatar") {
                (owner as unknown as Record<string, unknown>)[key] = value;
            }
        }
        const face = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);
        server.attach("sessions/remote-1/attachments/face.png", face);
        const session = client({
            operations: owner as unknown as typeof base,
            server,
            socket,
        });
        try {
            await session.settle();
            expect(
                await socket.rpc("remote-1:setAvatar", {
                    mimeType: "image/png",
                    ref: "sessions/remote-1/attachments/face.png",
                    size: face.length,
                }),
            ).toEqual({ success: true });
            expect(owner.seen()).toEqual([{ agentId: AGENT_ID, contentType: "image/png" }]);
        } finally {
            await session.close();
        }
    });

    it("says so when the picture the phone named is not there", async () => {
        const socket = new FakeSocket();
        const server = fakeServer({ avatars: true });
        const worn: unknown[] = [];
        const { operations } = fakeOperations({
            setSessionAvatar: async (...call) => {
                worn.push(call);
            },
        });
        const session = client({ operations, server, socket });
        try {
            await session.settle();
            expect(
                await socket.rpc("remote-1:setAvatar", {
                    mimeType: "image/png",
                    ref: "sessions/remote-1/attachments/missing.png",
                    size: 8,
                }),
            ).toEqual({ error: "Happy Agent could not read that picture." });
            expect(worn).toEqual([]);
        } finally {
            await session.close();
        }
    });

    it("refuses a picture for a session that has no bot to wear it", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        server.attach("sessions/remote-1/attachments/face.png", new Uint8Array([1, 2, 3]));
        const session = client({ operations: fakeOperations().operations, server, socket });
        try {
            await session.settle();
            expect(
                await socket.rpc("remote-1:setAvatar", {
                    mimeType: "image/png",
                    ref: "sessions/remote-1/attachments/face.png",
                    size: 3,
                }),
            ).toEqual({ error: "This session cannot be given a picture." });
            expect(server.posted("/attachments/request-download")).toHaveLength(0);
        } finally {
            await session.close();
        }
    });

    it("binds encrypted reads to the attached agent and ignores caller-supplied authority", async () => {
        const socket = new FakeSocket();
        const { calls, operations } = fakeOperations();
        const session = client({ operations, server: fakeServer(), socket });
        try {
            await session.settle();
            expect(
                await socket.rpc("remote-1:readFile", {
                    path: "a.txt",
                    cwd: "/outside",
                    agentId: "other",
                }),
            ).toEqual({ success: true, content: "", hash: "0".repeat(64) });
            expect(
                await socket.rpc("remote-1:readFileAtRevision", {
                    path: "old.txt",
                    revision: "a".repeat(40),
                    workspaceId: "other",
                }),
            ).toEqual({ success: true, content: "" });
            expect(calls).toEqual([
                { kind: "readFile", detail: { agentId: AGENT_ID, path: "a.txt" } },
                {
                    kind: "readFileAtRevision",
                    detail: { agentId: AGENT_ID, path: "old.txt", revision: "a".repeat(40) },
                },
            ]);
            expect(await socket.rpc("remote-2:readFile", { path: "a.txt" })).toEqual({
                error: "Invalid request",
            });
            expect(calls).toHaveLength(2);
        } finally {
            await session.close();
        }
    });

    it("rejects malformed reads and moving revision selectors before invoking an operation", async () => {
        const socket = new FakeSocket();
        const { calls, operations } = fakeOperations();
        const session = client({ operations, server: fakeServer(), socket });
        try {
            await session.settle();
            for (const revision of [
                "HEAD",
                "main",
                "origin/main",
                "abc",
                "A".repeat(40),
                "a".repeat(40) + ":outside",
            ]) {
                expect(
                    await socket.rpc("remote-1:readFileAtRevision", { path: "a.txt", revision }),
                ).toMatchObject({ success: false, code: "invalid" });
            }
            for (const params of [
                null,
                [],
                { path: "" },
                { path: 1 },
                { path: "a".repeat(16_385) },
            ]) {
                expect(await socket.rpc("remote-1:readFile", params)).toMatchObject({
                    success: false,
                    code: "invalid",
                });
            }
            expect(await socket.rpc("remote-1:gitState", null)).toMatchObject({
                success: false,
                code: "invalid",
            });
            expect(calls).toEqual([]);
        } finally {
            await session.close();
        }
    });

    it("keeps a maximum-sized file inside the encrypted relay budget and sanitizes failures", async () => {
        const socket = new FakeSocket();
        const content = Buffer.alloc(512 * 1024, 255).toString("base64");
        const { operations } = fakeOperations({
            readFile: async () => ({ success: true, content, hash: "a".repeat(64) }),
        });
        const session = client({ operations, server: fakeServer(), socket });
        try {
            await session.settle();
            const answer = await socket.rpc("remote-1:readFile", { path: "big.bin" });
            expect(answer).toEqual({ success: true, content, hash: "a".repeat(64) });
            expect(Buffer.byteLength(encode(answer))).toBeLessThan(950_000);
            operations.readFile = async () => {
                throw new Error("private /secret/path and credentials");
            };
            const failure = await socket.rpc("remote-1:readFile", { path: "a.txt" });
            expect(failure).toMatchObject({ success: false, code: "unavailable" });
            expect(JSON.stringify(failure)).not.toContain("secret");
        } finally {
            await session.close();
        }
    });

    it("refuses an oversized UTF-8 Git preview through the shared pre-encryption limit", async () => {
        const socket = new FakeSocket();
        const { operations } = fakeOperations({
            gitState: async () => ({
                success: true,
                git: {
                    facts: {
                        ahead: 0,
                        behind: 0,
                        branch: null,
                        detached: false,
                        head: null,
                        upstream: null,
                    },
                    comparison: "ready",
                    base: "a".repeat(40),
                    changedFiles: 300,
                    countsExact: true,
                    conflicted: false,
                    deletions: 0,
                    insertions: 0,
                    filesTruncated: false,
                    scannedAt: 1,
                    files: Array.from({ length: 300 }, (_, index) => ({
                        path: `${index}/${"界".repeat(1024)}`,
                        status: "untracked" as const,
                        staged: false,
                        unstaged: true,
                        binary: false,
                    })),
                },
            }),
        });
        const session = client({ operations, server: fakeServer(), socket });
        try {
            await session.settle();
            const answer = await socket.rpc("remote-1:gitState", {});
            expect(answer).toMatchObject({ success: false, code: "too_large" });
            expect(Buffer.byteLength(encode(answer))).toBeLessThan(1000);
        } finally {
            await session.close();
        }
    });

    it("sends what the outbox owes, encrypted, and forgets it once accepted", async () => {
        await sync.projectEvent(store.context, {
            agentId: AGENT_ID,
            eventId: "01900000-0000-7000-8000-000000000001",
            messages: [
                { localId: "rig:m1", payload: { content: { ev: { t: "text", text: "hi" } } } },
            ],
            now: 1_000,
        });
        const server = fakeServer();
        const session = client({
            operations: fakeOperations().operations,
            server,
            socket: new FakeSocket(),
        });
        await session.settle();

        const sent = server.posted("/v3/sessions/remote-1/messages")[0]?.body as {
            messages: { content: string; localId: string }[];
        };
        expect(sent.messages).toHaveLength(1);
        expect(sent.messages[0]?.localId).toBe("rig:m1");
        expect(decode(sent.messages[0]?.content ?? "")).toEqual({
            content: { ev: { t: "text", text: "hi" } },
        });
        expect(await sync.pending(store.context, AGENT_ID, 10)).toEqual([]);
        await session.close();
    });

    it("delivers what the person said on the phone", async () => {
        const server = fakeServer();
        const { calls, operations } = fakeOperations();
        server.deliver([
            remoteMessage(7, "remote-message-1", {
                content: { text: "carry on", type: "text" },
                meta: { model: "gpt-5.6-sol", modelProviderId: "codex", thinkingLevel: "high" },
                role: "user",
            }),
        ]);
        const session = client({ operations, server, socket: new FakeSocket() });
        await session.settle();

        const submitted = calls.find((call) => call.kind === "submit")
            ?.detail as HappyInboundMessage;
        expect(submitted.text).toBe("carry on");
        expect(submitted.remoteMessageId).toBe("happy:remote-message-1");
        expect(submitted.selection).toEqual({
            effort: "high",
            modelId: "gpt-5.6-sol",
            providerId: "codex",
        });
        expect(await sync.readSession(store.context, AGENT_ID)).toMatchObject({ lastRemoteSeq: 7 });
        await session.close();
    });

    it("republishes the composer mode the session reports once a message is delivered", async () => {
        const server = fakeServer();
        const socket = new FakeSocket();
        const base = fakeOperations();
        server.deliver([
            remoteMessage(7, "remote-message-1", {
                content: { text: "use Opus", type: "text" },
                meta: { model: "anthropic/opus-5", modelProviderId: "claude" },
                role: "user",
            }),
        ]);
        const session = client({
            operations: {
                ...base.operations,
                submit: async (_ctx, _agentId, message) => {
                    Object.assign(base.snapshot, {
                        lastMode: { ...PHONE_MODE, ...message.selection },
                    });
                },
            },
            server,
            socket,
        });
        await session.settle();

        const published = socket.emittedValues("update-metadata").at(-1) as { metadata: string };
        expect(decode(published.metadata)).toMatchObject({
            lastMode: { modelId: "anthropic/opus-5", providerId: "claude" },
        });
        await session.close();
    });

    it("stops waiting for an answer the dropped connection lost, and publishes once it is back", async () => {
        const server = fakeServer();
        const socket = new FakeSocket();
        socket.acknowledgements = [{ result: "success", version: 5 }];
        const base = fakeOperations();
        const session = client({ operations: base.operations, server, socket });
        await session.settle();

        // The write goes out just as the connection drops, so Happy never answers it.
        socket.acknowledgements = [UNANSWERED];
        await base.operations.saveDraft(store.context, AGENT_ID, {
            value: { ...PHONE_MODE, text: "Sent as the connection dropped" },
            updatedAt: 30_000,
        });
        session.kick();
        await vi.waitFor(() => expect(socket.emittedValues("update-metadata")).toHaveLength(2), {
            timeout: 3_000,
        });
        socket.acknowledgements = [{ result: "success", version: 6 }];
        socket.drop();
        socket.reconnect();

        // Well before the answer would have timed out, the write is made again.
        await vi.waitFor(() => expect(socket.emittedValues("update-metadata")).toHaveLength(3), {
            timeout: 5_000,
        });
        expect(
            decode((socket.emittedValues("update-metadata")[2] as { metadata: string }).metadata),
        ).toMatchObject({ draftUpdatedAt: 30_000 });
        await session.close();
    });

    it("adopts a newer remote draft, republishes only real changes, and reconciles on reconnect", async () => {
        const server = fakeServer();
        const socket = new FakeSocket();
        socket.acknowledgements = [{ result: "success", version: 5 }];
        const base = fakeOperations();
        const session = client({ operations: base.operations, server, socket });
        await session.settle();
        const latest = () =>
            decode(
                (socket.emittedValues("update-metadata").at(-1) as { metadata: string }).metadata,
            ) as Record<string, unknown>;
        const phoneDraft = {
            updatedAt: 12_345,
            value: { ...PHONE_MODE, text: "Typed on the phone" },
        };

        // The phone re-serializes the whole metadata through its own schema, which writes keys in
        // its order rather than Happy Agent's, at every nesting level.
        const adopted = { ...latest(), draft: phoneDraft.value, draftUpdatedAt: 12_345 };
        socket.update({
            body: {
                id: "remote-1",
                metadata: { value: encode(inAnotherKeyOrder(adopted)), version: 6 },
                t: "update-session",
            },
        });
        await session.settle();
        expect(base.calls.find((call) => call.kind === "saveDraft")?.detail).toEqual(phoneDraft);
        expect(base.snapshot.draft).toEqual(phoneDraft);
        expect(socket.emittedValues("update-metadata")).toHaveLength(1);

        // Something that really changed is still published, on top of the phone's version.
        socket.acknowledgements = [{ result: "success", version: 7 }];
        await base.operations.saveDraft(store.context, AGENT_ID, {
            value: { ...PHONE_MODE, text: "Finished on desktop" },
            updatedAt: 12_346,
        });
        await session.settle();
        const published = socket.emittedValues("update-metadata") as {
            expectedVersion: number;
            metadata: string;
        }[];
        expect(published).toHaveLength(2);
        expect(published[1]?.expectedVersion).toBe(6);
        expect(decode(published[1]!.metadata)).toMatchObject({
            draft: { ...PHONE_MODE, text: "Finished on desktop" },
            draftUpdatedAt: 12_346,
        });

        // A reconnect forces one compare-and-swap, which is what retrieves an edit made while the
        // socket was down: the mismatch carries it, and it is adopted and republished.
        const offlineDraft = {
            updatedAt: 20_000,
            value: { ...PHONE_MODE, text: "Written while offline" },
        };
        socket.acknowledgements = [
            {
                metadata: encode({
                    ...latest(),
                    draft: offlineDraft.value,
                    draftUpdatedAt: offlineDraft.updatedAt,
                }),
                result: "version-mismatch",
                version: 8,
            },
            { result: "success", version: 9 },
        ];
        socket.disconnect();
        socket.reconnect();
        await session.settle();

        expect(base.calls.filter((call) => call.kind === "saveDraft").at(-1)?.detail).toEqual(
            offlineDraft,
        );
        expect(socket.emittedValues("update-metadata")).toHaveLength(4);
        expect(latest()).toMatchObject({
            draft: offlineDraft.value,
            draftUpdatedAt: offlineDraft.updatedAt,
        });
        await session.close();
    });

    it("reconciles edits between HTTP hydration and the first socket connection", async () => {
        const server = fakeServer();
        const socket = new FakeSocket();
        const base = fakeOperations();
        const fetch = server.fetch;
        server.fetch = (async (input, init) => {
            if (String(input).endsWith("/v1/sessions")) {
                const { metadata } = JSON.parse(String(init?.body));
                const latest = { ...(decode(metadata) as object), draft: null, draftUpdatedAt: 42 };
                socket.acknowledgements = [
                    { metadata: encode(latest), result: "version-mismatch", version: 5 },
                    { result: "success", version: 6 },
                ];
                return Response.json({ session: { id: "remote-1", metadata, metadataVersion: 4 } });
            }
            return fetch(input, init);
        }) as typeof fetch;
        const session = client({ operations: base.operations, server, socket });
        await session.settle();
        expect(base.snapshot.draft).toEqual({ value: null, updatedAt: 42 });
        await session.close();
    });

    it("says nothing to the agent about Happy Agent's own message coming back", async () => {
        const server = fakeServer();
        const { calls, operations } = fakeOperations();
        server.deliver([
            remoteMessage(3, "remote-message-1", {
                content: { text: "mine", type: "text" },
                meta: { sentFrom: "rig" },
                role: "user",
            }),
        ]);
        const session = client({ operations, server, socket: new FakeSocket() });
        await session.settle();
        expect(calls.filter((call) => call.kind === "submit")).toEqual([]);
        expect(await sync.readSession(store.context, AGENT_ID)).toMatchObject({ lastRemoteSeq: 3 });
        await session.close();
    });

    it("answers a message it can never take, and keeps reading the ones behind it", async () => {
        const server = fakeServer();
        const calls: Call[] = [];
        const { operations } = fakeOperations({
            submit: async (_ctx, _agentId, message) => {
                calls.push({ detail: message, kind: "submit" });
                if (message.text === "use a model that is gone") {
                    throw new HappyMessageRefused("That model is not available.");
                }
            },
        });
        server.deliver([
            remoteMessage(4, "remote-message-1", {
                content: { text: "use a model that is gone", type: "text" },
                role: "user",
            }),
            remoteMessage(5, "remote-message-2", {
                content: { text: "and now this one", type: "text" },
                role: "user",
            }),
        ]);
        const session = client({ operations, server, socket: new FakeSocket() });
        await session.settle();

        const said = server
            .posted("/messages")
            .flatMap(
                (request) =>
                    (request.body as { messages: { localId: string; content: string }[] }).messages,
            );
        expect(said.map((one) => one.localId)).toContain("rig:refused:remote-message-1");
        const refusal = said.find((one) => one.localId === "rig:refused:remote-message-1");
        expect(decode(refusal!.content)).toMatchObject({
            role: "session",
            content: {
                id: "refused:remote-message-1",
                role: "agent",
                ev: {
                    t: "user-message-rejected",
                    ref: "remote-message-1",
                    reason: "That model is not available.",
                },
            },
        });
        // The message behind it still ran, and Happy was told to send neither again.
        expect(calls).toHaveLength(2);
        expect(await sync.readSession(store.context, AGENT_ID)).toMatchObject({ lastRemoteSeq: 5 });
        await session.close();
    });

    it("drops a selection naming a permission mode Happy Agent does not have", async () => {
        const server = fakeServer();
        const { calls, operations } = fakeOperations();
        server.deliver([
            remoteMessage(1, "remote-message-1", {
                content: { text: "go", type: "text" },
                meta: { permissionMode: "anything_goes" },
                role: "user",
            }),
        ]);
        const session = client({ operations, server, socket: new FakeSocket() });
        await session.settle();
        const submitted = calls.find((call) => call.kind === "submit")
            ?.detail as HappyInboundMessage;
        expect(submitted.selection.permissionMode).toBeUndefined();
        await session.close();
    });

    it("tells Happy whether the agent is working", async () => {
        const socket = new FakeSocket();
        const { operations, snapshot } = fakeOperations();
        const working = { ...snapshot, working: true };
        const session = client({
            operations: { ...operations, session: async () => working },
            server: fakeServer(),
            socket,
        });
        await session.settle();
        expect(socket.emittedValues("session-alive")[0]).toMatchObject({
            sid: "remote-1",
            thinking: true,
        });
        await session.close();
    });

    it("publishes the session's own facts, encrypted", async () => {
        const socket = new FakeSocket();
        const session = client({
            operations: fakeOperations().operations,
            server: fakeServer(),
            socket,
        });
        await session.settle();
        const published = socket.emittedValues("update-metadata")[0] as {
            expectedVersion: number;
            metadata: string;
        };
        expect(published.expectedVersion).toBe(4);
        expect(decode(published.metadata)).toMatchObject({
            client: { id: "rig", name: "Happy Agent", version: "1.2.3" },
            draft: null,
            draftUpdatedAt: null,
            lastMode: null,
        });
        await session.close();
    });

    it("tells which project, workspace, and provider changes its published facts depend on", async () => {
        // Every catalog event and every provider usage change used to republish all attached
        // sessions, each a full sync pass. Sixty sessions made one workspace rename stall the
        // daemon for over a second, so changes now reach only the sessions they describe.
        const socket = new FakeSocket();
        const { operations, snapshot } = fakeOperations();
        Object.assign(snapshot, {
            project: { id: "project-1", kind: "regular", name: "Rig" },
            workspace: { id: "workspace-1", name: "RPC" },
        });
        const session = client({ operations, server: fakeServer(), socket });
        expect(session.concerns({ projectId: "project-2" })).toBe(true);

        await session.settle();

        expect(session.concerns({ projectId: "project-1" })).toBe(true);
        expect(session.concerns({ workspaceId: "workspace-1" })).toBe(true);
        expect(session.concerns({ providerId: "codex" })).toBe(true);
        expect(session.concerns({ projectId: "project-2" })).toBe(false);
        expect(session.concerns({ workspaceId: "workspace-2" })).toBe(false);
        expect(session.concerns({ providerId: "claude" })).toBe(false);
        expect(session.concerns({})).toBe(false);
        await session.close();
    });

    it("paces passes for a session that keeps changing, while a quiet change goes at once", async () => {
        // Every durable event of a working agent kicks its session. Running the next full pass
        // the moment the previous one finished made one streaming agent cost tens of passes a
        // second on the daemon's only thread.
        const socket = new FakeSocket();
        const server = fakeServer();
        const session = client({ operations: fakeOperations().operations, server, socket });
        const fetches = () => server.requests.filter((one) => one.url.includes("/messages")).length;
        vi.useFakeTimers();
        try {
            await session.settle();
            await vi.advanceTimersByTimeAsync(1_100);
            const before = fetches();
            session.kick();
            await vi.advanceTimersByTimeAsync(10);
            expect(fetches()).toBe(before + 1);
            for (let index = 0; index < 20; index += 1) session.kick();
            await vi.advanceTimersByTimeAsync(500);
            expect(fetches()).toBe(before + 1);
            await vi.advanceTimersByTimeAsync(600);
            expect(fetches()).toBe(before + 2);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(fetches()).toBe(before + 2);
        } finally {
            await session.close();
            vi.useRealTimers();
        }
    });

    it("does not republish facts that have not changed", async () => {
        const socket = new FakeSocket();
        const session = client({
            operations: fakeOperations().operations,
            server: fakeServer(),
            socket,
        });
        await session.settle();
        await session.settle();
        expect(socket.emittedValues("update-metadata")).toHaveLength(1);
        await session.close();
    });

    it("republishes metadata only when the latest meaningful-message timestamp changes", async () => {
        const socket = new FakeSocket();
        const { operations, snapshot } = fakeOperations();
        let lastMeaningfulMessageAt = 1_000;
        const session = client({
            operations: {
                ...operations,
                session: async () => ({ ...snapshot, lastMeaningfulMessageAt }),
            },
            server: fakeServer(),
            socket,
        });
        await session.settle();
        await session.settle();
        expect(socket.emittedValues("update-metadata")).toHaveLength(1);

        lastMeaningfulMessageAt = 2_000;
        await session.settle();
        const updates = socket.emittedValues("update-metadata") as { metadata: string }[];
        expect(updates).toHaveLength(2);
        expect(decode(updates[1]!.metadata)).toMatchObject({
            lastMeaningfulMessageAt: 2_000,
        });
        await session.close();
    });

    it("republishes Git line counts and clears them when comparison becomes unavailable", async () => {
        const socket = new FakeSocket();
        const { operations, snapshot } = fakeOperations();
        let git: HappySessionSnapshot["git"] = {
            changedFiles: 2,
            countsExact: true,
            deletions: 4,
            insertions: 12,
        };
        const session = client({
            operations: {
                ...operations,
                session: async () => ({ ...snapshot, ...(git === undefined ? {} : { git }) }),
            },
            server: fakeServer(),
            socket,
        });
        await session.settle();
        expect(
            decode((socket.emittedValues("update-metadata")[0] as { metadata: string }).metadata),
        ).toMatchObject({ git });

        git = undefined;
        await session.settle();
        const updates = socket.emittedValues("update-metadata") as { metadata: string }[];
        expect(updates).toHaveLength(2);
        expect(decode(updates[1]!.metadata)).not.toHaveProperty("git");
        await session.close();
    });

    it("puts Happy Agent's facts back on top of whatever was written first", async () => {
        const socket = new FakeSocket();
        socket.acknowledgements = [
            { metadata: encode({ theirs: "kept" }), result: "version-mismatch", version: 9 },
            { result: "success", version: 10 },
        ];
        const session = client({
            operations: fakeOperations().operations,
            server: fakeServer(),
            socket,
        });
        await session.settle();
        const attempts = socket.emittedValues("update-metadata") as { metadata: string }[];
        expect(attempts).toHaveLength(2);
        expect(decode(attempts[1]?.metadata ?? "")).toMatchObject({
            draft: null,
            draftUpdatedAt: null,
            lastMode: null,
            theirs: "kept",
        });
        await session.close();
    });

    it.each(["task", "project"] as const)(
        "does not retain client-written catalog identities on a %s session",
        async (kind) => {
            const socket = new FakeSocket();
            socket.acknowledgements = [
                {
                    metadata: encode({
                        bot: { id: "stale-bot" },
                        task: { id: "stale-task", canArchive: true, orderKey: "old" },
                    }),
                    result: "version-mismatch",
                    version: 9,
                },
            ];
            const { operations, snapshot } = fakeOperations();
            const task = {
                id: "real-task",
                name: "Task",
                folderName: "task",
                orderKey: "0001",
                canArchive: false,
                owner: null,
            };
            const project = { id: "real-project", kind: "regular" as const, name: "Project" };
            const workspace = { id: "real-workspace", name: "Workspace" };
            const session = client({
                operations: {
                    ...operations,
                    session: async () => ({
                        ...snapshot,
                        ...(kind === "task" ? { task } : { project, workspace }),
                    }),
                },
                server: fakeServer(),
                socket,
            });
            try {
                await session.settle();
                const last = socket.emittedValues("update-metadata").at(-1) as { metadata: string };
                const published = decode(last.metadata);
                expect(published).not.toHaveProperty("bot");
                if (kind === "task") expect(published).toMatchObject({ task });
                else {
                    expect(published).not.toHaveProperty("task");
                    expect(published).toMatchObject({
                        project,
                        workspace: { ...workspace, kind: "worktree" },
                    });
                }
            } finally {
                await session.close();
            }
        },
    );

    it("clears stale archive and project metadata when restoring the same bot session", async () => {
        const socket = new FakeSocket();
        socket.acknowledgements = [
            {
                metadata: encode({
                    lifecycleState: "archived",
                    archivedBy: "rig",
                    archiveReason: "old",
                    lifecycleStateSince: 1,
                    project: { id: "synthetic", name: "old", kind: "regular" },
                    workspace: { id: "bot-workspace", name: "old", kind: "worktree" },
                    theirs: "kept",
                }),
                result: "version-mismatch",
                version: 9,
            },
        ];
        const { operations, snapshot } = fakeOperations();
        const bot = {
            id: "bot-1",
            name: "Assistant",
            username: "assistant",
            workspaceId: "bot-workspace",
            orderKey: "1",
            systemKey: null,
        };
        const session = client({
            operations: { ...operations, session: async () => ({ ...snapshot, bot }) },
            server: fakeServer(),
            socket,
        });
        try {
            await session.settle();
            const attempts = socket.emittedValues("update-metadata") as { metadata: string }[];
            const restored = decode(attempts.at(-1)!.metadata);
            expect(restored).toMatchObject({ bot, lifecycleState: "active", theirs: "kept" });
            for (const field of [
                "archivedBy",
                "archiveReason",
                "lifecycleStateSince",
                "project",
                "workspace",
            ]) {
                expect(restored).not.toHaveProperty(field);
            }
        } finally {
            await session.close();
        }
    });

    it("publishes a question the session is waiting on", async () => {
        const socket = new FakeSocket();
        const { operations, pending } = fakeOperations();
        pending.push({
            askingAgentId: AGENT_ID,
            context: "Deciding.",
            createdAt: 1_000,
            id: "req-1",
            question: "Which way?",
            status: "pending",
            updatedAt: 1_000,
        } as UserInputRequest);
        const session = client({ operations, server: fakeServer(), socket });
        await session.settle();
        const published = socket.emittedValues("update-state")[0] as { agentState: string };
        expect(decode(published.agentState)).toMatchObject({
            communications: { "req-1": { kind: "form", toolUseId: "req-1" } },
        });
        await session.close();
    });

    it("asks Happy to notify the phone once about each question it publishes", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const { operations, pending } = fakeOperations();
        const question = (id: string, extra: Record<string, unknown> = {}) =>
            ({
                askingAgentId: AGENT_ID,
                createdAt: 1_000,
                id,
                question: "Which way?",
                status: "pending",
                updatedAt: 1_000,
                ...extra,
            }) as UserInputRequest;
        pending.push(question("req-1"));
        const session = client({ operations, server, socket });
        try {
            await session.settle();
            await vi.waitFor(() => expect(server.posted("/push-event")).toHaveLength(1));
            expect(server.posted("/push-event")[0]).toEqual({
                body: {
                    body: "An agent is waiting for your answer.",
                    kind: "question",
                    title: "Question",
                },
                method: "POST",
                url: `${SERVER}/v1/sessions/remote-1/push-event`,
            });

            // A permission a harness asks for is announced as one; the open question is not again.
            pending.push(
                question("req-2", {
                    permissionRequest: { server: "printer", source: "mcp_elicitation" },
                }),
            );
            session.kick();
            await session.settle();
            await vi.waitFor(() => expect(server.posted("/push-event")).toHaveLength(2));
            expect(server.posted("/push-event")[1]?.body).toMatchObject({ kind: "permission" });

            session.kick();
            await session.settle();
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(server.posted("/push-event")).toHaveLength(2);
        } finally {
            await session.close();
        }
    });

    it("does not notify again about a question Happy already held before a restart", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const { operations, pending } = fakeOperations();
        pending.push({
            askingAgentId: AGENT_ID,
            createdAt: 1_000,
            id: "req-1",
            question: "Which way?",
            status: "pending",
            updatedAt: 1_000,
        } as UserInputRequest);
        const fetch = (async (input: string | URL, init: RequestInit = {}) => {
            const response = await server.fetch(input, init);
            if (String(input).endsWith("/v1/sessions") && init.method === "POST") {
                const answer = (await response.json()) as { session: Record<string, unknown> };
                return Response.json({
                    session: {
                        ...answer.session,
                        agentState: encode({
                            communications: { "req-1": { kind: "form", toolUseId: "req-1" } },
                            completedCommunications: {},
                        }),
                        agentStateVersion: 3,
                    },
                });
            }
            return response;
        }) as typeof globalThis.fetch;
        const session = client({ operations, server: { ...server, fetch }, socket });
        try {
            await session.settle();
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(socket.emittedValues("update-state")).toHaveLength(1);
            expect(server.posted("/push-event")).toEqual([]);
        } finally {
            await session.close();
        }
    });

    it("publishes Fable account quota where the native app reads session limits", async () => {
        const socket = new FakeSocket();
        const session = client({
            operations: fakeOperations({
                providerUsage: () =>
                    ({
                        capturedAt: 2_000,
                        credits: null,
                        exhausted: false,
                        planName: "Max",
                        providerId: "codex",
                        vendor: "claude",
                        windows: {
                            fableWeekly: {
                                durationMs: 604_800_000,
                                resetsAt: 3_000,
                                startsAt: 1_000,
                                usedPercent: 64,
                            },
                            fiveHour: null,
                            monthly: null,
                            weekly: null,
                        },
                    }) as never,
            }).operations,
            server: fakeServer(),
            socket,
        });
        await session.settle();
        const published = socket.emittedValues("update-state")[0] as { agentState: string };
        expect(decode(published.agentState)).toMatchObject({
            usageLimits: {
                capturedAt: 2_000,
                windows: [{ id: "seven_day_fable", label: "Fable 7-day", utilization: 64 }],
            },
        });
        await session.close();
    });

    it("says nothing about questions when there are none", async () => {
        const socket = new FakeSocket();
        const session = client({
            operations: fakeOperations().operations,
            server: fakeServer(),
            socket,
        });
        await session.settle();
        expect(socket.emittedValues("update-state")).toEqual([]);
        await session.close();
    });
});

describe("answering what the phone asks of a session", () => {
    it("stops the agent", async () => {
        const socket = new FakeSocket();
        const { calls, operations } = fakeOperations();
        const session = client({ operations, server: fakeServer(), socket });
        await session.settle();
        expect(await socket.rpc("remote-1:abort", {})).toEqual({ success: true });
        expect(calls.some((call) => call.kind === "abort")).toBe(true);
        await session.close();
    });

    it("ends the session for the kill switch", async () => {
        const socket = new FakeSocket();
        const { calls, operations } = fakeOperations();
        const session = client({ operations, server: fakeServer(), socket });
        await session.settle();
        expect(await socket.rpc("remote-1:killSession", {})).toEqual({ success: true });
        expect(calls.find((call) => call.kind === "archive")?.detail).toBe(SESSION_ID);
        await session.close();
    });

    it("records an answer to a question it is actually waiting on", async () => {
        const socket = new FakeSocket();
        const { calls, operations, pending } = fakeOperations();
        pending.push({
            askingAgentId: AGENT_ID,
            context: "Deciding.",
            createdAt: 1_000,
            id: "req-1",
            question: "Which way?",
            status: "pending",
            updatedAt: 1_000,
        } as UserInputRequest);
        const session = client({ operations, server: fakeServer(), socket });
        await session.settle();
        await socket.rpc("remote-1:communication", {
            answers: { "req-1": { custom: "left" } },
            id: "req-1",
            status: "answered",
        });
        expect(calls.find((call) => call.kind === "answer")?.detail).toEqual({
            answers: { "req-1": { custom: "left" } },
            requestId: "req-1",
        });
        await session.close();
    });

    it("ignores an answer to a question nobody is asking", async () => {
        const socket = new FakeSocket();
        const { calls, operations } = fakeOperations();
        const session = client({ operations, server: fakeServer(), socket });
        await session.settle();
        await socket.rpc("remote-1:communication", {
            answers: {},
            id: "req-gone",
            status: "answered",
        });
        expect(calls.filter((call) => call.kind === "answer")).toEqual([]);
        await session.close();
    });

    it("refuses a request addressed to another session", async () => {
        const socket = new FakeSocket();
        const { calls, operations } = fakeOperations();
        const session = client({ operations, server: fakeServer(), socket });
        await session.settle();
        expect(await socket.rpc("remote-2:abort", {})).toEqual({ error: "Invalid request" });
        expect(calls.filter((call) => call.kind === "abort")).toEqual([]);
        await session.close();
    });
});

describe("ending a session", () => {
    it("finishes archival without applying a pending phone draft to an archived task", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const { operations } = fakeOperations();
        const session = client({ operations, server, socket });
        await session.settle();
        const save = vi
            .spyOn(operations, "saveDraft")
            .mockRejectedValue(new Error("Task is archived"));
        socket.update({
            body: {
                t: "update-session",
                id: "remote-1",
                metadata: {
                    value: encode({
                        draft: { ...PHONE_MODE, text: "Late draft" },
                        draftUpdatedAt: 300,
                    }),
                    version: 8,
                },
            },
        });
        await session.archive();
        expect(save).not.toHaveBeenCalled();
        const final = socket.emittedValues("update-metadata").at(-1) as { metadata: string };
        expect(decode(final.metadata)).toMatchObject({ lifecycleState: "archived" });
        expect(server.posted("/v1/sessions/remote-1/archive")).toHaveLength(1);
    });

    it("keeps the published snapshot intact even if a relay unexpectedly accepts a live retirement probe", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const session = client({ operations: fakeOperations().operations, server, socket });
        await session.settle();
        const before = socket.emittedValues("update-metadata").at(-1) as { metadata: string };
        socket.acknowledgements.push({ result: "success", version: 5 });
        await session.archive({ metadataOnly: true });
        const probe = socket.emittedValues("update-metadata").at(-1) as {
            expectedVersion: number;
            metadata: string;
        };
        expect(probe.expectedVersion).toBe(-1);
        expect(decode(probe.metadata)).toEqual(decode(before.metadata));
    });

    it.each([false, true])(
        "retires only stored metadata after membership loss (cold=%s)",
        async (cold) => {
            const socket = new FakeSocket();
            const server = fakeServer();
            const { operations } = fakeOperations();
            const session = client({ operations, server, socket });
            if (cold) {
                await sync.setRemoteSession(store.context, AGENT_ID, "remote-1", Date.now());
            } else {
                await session.settle();
            }
            const stored = {
                task: { id: "task-1", name: "Previously shared" },
                name: "Previously shared",
            };
            socket.acknowledgements.push(
                { result: "version-mismatch", version: 8, metadata: encode(stored) },
                { result: "success", version: 9 },
            );
            const read = vi
                .spyOn(operations, "session")
                .mockRejectedValue(new Error("Must not read after leaving"));
            const questions = vi.spyOn(operations, "pendingQuestions");
            const before = server.requests.length;
            await sync.projectEvent(store.context, {
                agentId: AGENT_ID,
                eventId: "01900000-0000-7000-8000-000000000002",
                messages: [{ localId: "post-leave", payload: { text: "Must not publish" } }],
                now: 2_000,
            });
            await session.archive({ metadataOnly: true });
            expect(read).not.toHaveBeenCalled();
            expect(questions).not.toHaveBeenCalled();
            expect(server.requests.slice(before)).toEqual([
                expect.objectContaining({
                    method: "POST",
                    url: `${SERVER}/v1/sessions/remote-1/archive`,
                }),
            ]);
            const writes = socket.emittedValues("update-metadata") as {
                expectedVersion: number;
                metadata: string;
            }[];
            expect(writes.at(-2)?.expectedVersion).toBe(-1);
            if (cold) {
                expect(decode(writes.at(-2)!.metadata)).toMatchObject({
                    lifecycleState: "archived",
                });
                expect(decode(writes.at(-2)!.metadata)).not.toHaveProperty("task");
            }
            expect(decode(writes.at(-1)!.metadata)).toMatchObject({
                ...stored,
                lifecycleState: "archived",
            });
            expect(JSON.stringify(writes.map((write) => decode(write.metadata)))).not.toContain(
                "Must not publish",
            );
        },
    );

    it("unsubscribes without ending the turn, archiving, or changing its durable cursor", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const session = client({ operations: fakeOperations().operations, server, socket });
        await session.settle();
        const before = await sync.readSession(store.context, AGENT_ID);
        await session.unsubscribe();
        expect(socket.connected).toBe(false);
        expect(socket.emittedValues("session-end")).toEqual([]);
        expect(server.posted("/v1/sessions/remote-1/archive")).toEqual([]);
        expect(await sync.readSession(store.context, AGENT_ID)).toEqual(before);
        // Ordinary cleanup cannot turn an earlier unsubscribe into a session end.
        await session.close();
        expect(socket.emittedValues("session-end")).toEqual([]);
    });

    it("settles archive metadata after the relay echoes its own update", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const session = client({ operations: fakeOperations().operations, server, socket });
        await session.settle();
        let now = 1_800_000_000_000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => ++now);
        const emit = socket.emit.bind(socket);
        let metadataWrites = 0;
        const echo = vi.spyOn(socket, "emit").mockImplementation((event, ...values) => {
            emit(event, ...values);
            // A real relay broadcasts metadata writes back to the session socket.
            // Bound the broken case so the regression fails without an infinite loop.
            if (event === "update-metadata" && ++metadataWrites < 4) socket.update();
        });
        try {
            await session.archive();
            expect(metadataWrites).toBe(1);
            expect(server.posted("/v1/sessions/remote-1/archive")).toHaveLength(1);
            expect(socket.connected).toBe(false);
        } finally {
            await session.close();
            echo.mockRestore();
            clock.mockRestore();
        }
    });

    it("tells Happy the session is over and archives it", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const session = client({ operations: fakeOperations().operations, server, socket });
        await session.settle();
        await session.archive();
        expect(socket.emittedValues("session-end")[0]).toMatchObject({ sid: "remote-1" });
        expect(server.posted("/v1/sessions/remote-1/archive")).toHaveLength(1);
    });

    it("ends in Happy Agent even when Happy refuses the archive", async () => {
        const socket = new FakeSocket();
        const server = fakeServer();
        const failing = {
            ...server,
            fetch: (async (input: string | URL, init: RequestInit = {}) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.endsWith("/archive")) return new Response("no", { status: 500 });
                return await (server.fetch as unknown as typeof fetch)(input, init);
            }) as unknown as typeof fetch,
        };
        const session = client({
            operations: fakeOperations().operations,
            server: failing,
            socket,
        });
        await session.settle();
        await expect(session.archive()).resolves.toBeUndefined();
    });

    it("stops answering the phone once the session has ended", async () => {
        const socket = new FakeSocket();
        const { calls, operations } = fakeOperations();
        const session = client({ operations, server: fakeServer(), socket });
        await session.settle();
        const archiving = session.archive();
        const answer = await socket.rpc("remote-1:abort", {});
        await archiving;
        expect(answer).toEqual({ error: "This session has ended." });
        expect(calls.filter((call) => call.kind === "abort")).toEqual([]);
    });
});

describe("publishing account quota without churn", () => {
    it("does not republish agent state when only the quota capture time moved", async () => {
        const socket = new FakeSocket();
        let usage = {
            capturedAt: 2_000,
            credits: null,
            exhausted: false,
            planName: "Max",
            providerId: "codex",
            vendor: "claude",
            windows: {
                fableWeekly: null,
                fiveHour: {
                    durationMs: 18_000_000,
                    resetsAt: 3_000,
                    startsAt: 1_000,
                    usedPercent: 40,
                },
                monthly: null,
                weekly: null,
            },
        };
        const session = client({
            operations: fakeOperations({ providerUsage: () => usage as never }).operations,
            server: fakeServer(),
            socket,
        });
        await session.settle();
        expect(socket.emittedValues("update-state")).toHaveLength(1);

        // Every provider usage snapshot is captured anew, usually with nothing else changed.
        usage = { ...usage, capturedAt: 152_000 };
        await session.settle();
        expect(socket.emittedValues("update-state")).toHaveLength(1);

        usage = {
            ...usage,
            capturedAt: 302_000,
            windows: { ...usage.windows, fiveHour: { ...usage.windows.fiveHour, usedPercent: 41 } },
        };
        await session.settle();
        const published = socket.emittedValues("update-state") as { agentState: string }[];
        expect(published).toHaveLength(2);
        expect(decode(published[1]!.agentState)).toMatchObject({
            usageLimits: { capturedAt: 302_000, windows: [{ id: "five_hour", utilization: 41 }] },
        });
        await session.close();
    });
});

describe("recovering a missing relay session", () => {
    it("receives a low-sequence phone message after rebinding a session with a high incoming cursor", async () => {
        const server = fakeServer();
        const original = server.fetch;
        const { calls, operations } = fakeOperations();
        let missing = false;
        const cursors: string[] = [];
        server.fetch = (async (input, init) => {
            const url = new URL(String(input));
            if (missing && url.pathname === "/v1/sessions")
                return Response.json({ session: { id: "new-session", metadataVersion: 0 } });
            if (missing && url.pathname === "/v3/sessions/remote-1/messages")
                return Response.json({ error: "Session not found" }, { status: 404 });
            if (url.pathname === "/v3/sessions/new-session/messages") {
                cursors.push(url.searchParams.get("after_seq")!);
                return Response.json({
                    messages:
                        cursors.length === 1
                            ? [
                                  remoteMessage(1, "new-input", {
                                      role: "user",
                                      content: { type: "text", text: "New phone message" },
                                  }),
                              ]
                            : [],
                });
            }
            return await original(input, init);
        }) as typeof fetch;
        const session = client({ operations, server, socket: new FakeSocket() });
        try {
            await session.settle();
            await sync.advanceRemoteSequence(store.context, AGENT_ID, 999, 2_000);
            missing = true;
            await session.settle();
            expect(cursors[0]).toBe("0");
            expect(calls.filter((call) => call.kind === "submit")).toEqual([
                expect.objectContaining({
                    detail: expect.objectContaining({
                        text: "New phone message",
                        remoteMessageId: "happy:new-input",
                    }),
                }),
            ]);
            expect((await sync.readSession(store.context, AGENT_ID))?.lastRemoteSeq).toBe(1);
        } finally {
            await session.close();
        }
    });

    it.each([
        { status: 404, body: { error: "Route not found" } },
        { status: 404, body: { message: "Session not found" } },
        { status: 401, body: { error: "Session not found" } },
        { status: 404, body: "Session not found" },
        { status: 404, body: "<html>A proxy error</html>" },
        { status: 404, body: { error: "Session not found", padding: "x".repeat(4096) } },
    ])(
        "does not treat a different message failure as a stale binding (case %#)",
        async ({ status, body }) => {
            const server = fakeServer();
            const original = server.fetch;
            let creates = 0;
            server.fetch = (async (input, init) => {
                if (String(input).endsWith("/v1/sessions")) creates++;
                if (String(input).includes("/messages"))
                    return typeof body === "string"
                        ? new Response(body, { status })
                        : Response.json(body, { status });
                return await original(input, init);
            }) as typeof fetch;
            const session = client({
                operations: fakeOperations().operations,
                server,
                socket: new FakeSocket(),
            });
            try {
                await session.settle();
                await session.settle();
                expect(creates).toBe(1);
                expect(await sync.readSession(store.context, AGENT_ID)).toMatchObject({
                    remoteSessionId: "remote-1",
                });
            } finally {
                await session.close();
            }
        },
    );

    it("does not reattach when the session creation route itself returns the missing-session error", async () => {
        const server = fakeServer();
        server.fetch = vi.fn(async () =>
            Response.json({ error: "Session not found" }, { status: 404 }),
        ) as unknown as typeof fetch;
        const session = client({
            operations: fakeOperations().operations,
            server,
            socket: new FakeSocket(),
        });
        try {
            await session.settle();
            expect(server.fetch).toHaveBeenCalledTimes(1);
            expect(
                (await sync.readSession(store.context, AGENT_ID))?.remoteSessionId,
            ).toBeUndefined();
        } finally {
            await session.close();
        }
    });

    it("repairs one remote-only deletion on incoming reads, preserves a same-id cursor, and pauses on a second deletion", async () => {
        const server = fakeServer();
        const original = server.fetch;
        let missing = false;
        let creates = 0;
        let requests = 0;
        const reads: number[] = [];
        server.fetch = (async (input, init) => {
            requests++;
            const url = new URL(String(input));
            if (url.pathname === "/v1/sessions") {
                creates++;
                missing = false;
            }
            if (url.pathname.endsWith("/messages")) {
                if (init?.method !== "POST") reads.push(Number(url.searchParams.get("after_seq")));
                if (missing) return Response.json({ error: "Session not found" }, { status: 404 });
            }
            return await original(input, init);
        }) as typeof fetch;
        const socket = new FakeSocket();
        const session = client({
            operations: fakeOperations().operations,
            server,
            socket,
        });
        vi.useFakeTimers();
        try {
            await session.settle();
            await sync.advanceRemoteSequence(store.context, AGENT_ID, 99, 2_000);
            missing = true;
            await session.settle();
            expect(creates).toBe(2);
            expect(reads.slice(-2)).toEqual([99, 99]);
            expect((await sync.readSession(store.context, AGENT_ID))?.lastRemoteSeq).toBe(99);
            missing = true;
            await sync.enqueue(
                store.context,
                AGENT_ID,
                [{ localId: "kept", payload: { text: "Keep me" } }],
                3_000,
            );
            await session.settle();
            const attempts = reads.length;
            const requestCount = requests;
            socket.update();
            socket.reconnect();
            await vi.advanceTimersByTimeAsync(60_000);
            await session.settle();
            expect(requests).toBe(requestCount);
            expect(creates).toBe(2);
            expect(reads).toHaveLength(attempts);
            expect(await sync.pending(store.context, AGENT_ID, 10)).toHaveLength(1);
        } finally {
            await session.close();
            vi.useRealTimers();
        }
    });

    it("keeps retrying transient reattachment failures without spending the successful-rebind budget", async () => {
        const server = fakeServer();
        const original = server.fetch;
        let missing = false;
        let attempts = 0;
        server.fetch = (async (input, init) => {
            const url = new URL(String(input));
            if (missing && url.pathname === "/v1/sessions") {
                attempts++;
                if (attempts === 1) throw new Error("Network disconnected");
                if (attempts === 2) throw new DOMException("Timed out", "TimeoutError");
                if (attempts <= 4) return new Response(null, { status: 503 });
                missing = false;
            }
            if (missing && url.pathname.endsWith("/messages"))
                return Response.json({ error: "Session not found" }, { status: 404 });
            return await original(input, init);
        }) as typeof fetch;
        const session = client({
            operations: fakeOperations().operations,
            server,
            socket: new FakeSocket(),
        });
        vi.useFakeTimers();
        try {
            await session.settle();
            await sync.enqueue(
                store.context,
                AGENT_ID,
                [{ localId: "kept", payload: { text: "Keep me" } }],
                2_000,
            );
            const before = await sync.readSession(store.context, AGENT_ID);
            missing = true;
            await session.settle();
            expect(attempts).toBe(1);
            for (const attempt of [2, 3, 4, 5]) {
                await vi.advanceTimersByTimeAsync(1_999);
                expect(attempts).toBe(attempt - 1);
                expect(await sync.readSession(store.context, AGENT_ID)).toEqual(before);
                expect(await sync.pending(store.context, AGENT_ID, 10)).toHaveLength(1);
                await vi.advanceTimersByTimeAsync(1);
                expect(attempts).toBe(attempt);
            }
            expect(await sync.pending(store.context, AGENT_ID, 10)).toEqual([]);
        } finally {
            await session.close();
            vi.useRealTimers();
        }
    });

    it.each([false, true])(
        "does not recreate a missing session while archiving (metadata only=%s)",
        async (metadataOnly) => {
            const server = fakeServer();
            const original = server.fetch;
            let missing = false;
            let creates = 0;
            server.fetch = (async (input, init) => {
                if (String(input).endsWith("/v1/sessions")) creates++;
                if (missing) return Response.json({ error: "Session not found" }, { status: 404 });
                return await original(input, init);
            }) as typeof fetch;
            const session = client({
                operations: fakeOperations().operations,
                server,
                socket: new FakeSocket(),
            });
            await session.settle();
            await sync.enqueue(
                store.context,
                AGENT_ID,
                [{ localId: "kept", payload: { text: "Keep me" } }],
                2_000,
            );
            missing = true;
            await session.archive({ metadataOnly });
            expect(creates).toBe(1);
            expect(await sync.pending(store.context, AGENT_ID, 10)).toHaveLength(1);
        },
    );

    it.each(["close", "clear"])(
        "does not apply a late reattachment after a concurrent %s",
        async (change) => {
            const server = fakeServer();
            const original = server.fetch;
            let missing = false;
            let entered!: () => void;
            const creating = new Promise<void>((resolve) => {
                entered = resolve;
            });
            let release!: (response: Response) => void;
            server.fetch = (async (input, init) => {
                const url = new URL(String(input));
                if (missing && url.pathname === "/v1/sessions") {
                    entered();
                    return await new Promise<Response>((resolve) => {
                        release = resolve;
                    });
                }
                if (missing && url.pathname.endsWith("/messages"))
                    return Response.json({ error: "Session not found" }, { status: 404 });
                return await original(input, init);
            }) as typeof fetch;
            const session = client({
                operations: fakeOperations().operations,
                server,
                socket: new FakeSocket(),
            });
            try {
                await session.settle();
                await sync.enqueue(
                    store.context,
                    AGENT_ID,
                    [{ localId: "kept", payload: { text: "Keep me" } }],
                    2_000,
                );
                const before = await sync.readSession(store.context, AGENT_ID);
                missing = true;
                const pending = session.settle();
                await creating;
                const closing = change === "close" ? session.unsubscribe() : undefined;
                if (change === "clear")
                    await sync.clearRemoteSession(store.context, AGENT_ID, 3_000);
                release(Response.json({ session: { id: "late-binding", metadataVersion: 0 } }));
                await Promise.all([pending, closing]);
                expect((await sync.readSession(store.context, AGENT_ID))?.remoteSessionId).toBe(
                    change === "close" ? before!.remoteSessionId : undefined,
                );
                expect(await sync.pending(store.context, AGENT_ID, 10)).toHaveLength(1);
            } finally {
                await session.close();
            }
        },
    );

    it("reattaches a stale binding and delivers the entire ordered outbox with stable retry identities", async () => {
        const server = fakeServer();
        const { calls, operations } = fakeOperations();
        const sockets = new Map<string, FakeSocket>();
        const delivered = new Map<string, unknown>();
        const attempts: string[][] = [];
        const attachments: Record<string, unknown>[] = [];
        let missing = false;
        let loseAnswer = true;
        const session = new HappySessionClient({
            agentId: AGENT_ID,
            configuration: CONFIGURATION,
            context: store.context,
            fetch: (async (input, init = {}) => {
                const url = String(input);
                if (url.endsWith("/v1/sessions")) {
                    attachments.push(JSON.parse(String(init.body)));
                    return Response.json({
                        session: {
                            id: missing ? "remote-rebound" : "remote-1",
                            metadata: encode({ custom: "remote metadata" }),
                            metadataVersion: missing ? 17 : 4,
                        },
                    });
                }
                if (missing && new URL(url).pathname === "/v3/sessions/remote-1/messages") {
                    return Response.json({ error: "Session not found" }, { status: 404 });
                }
                if (url.includes("/messages") && init.method === "POST") {
                    const body = JSON.parse(String(init.body)) as {
                        messages: { content: string; localId: string }[];
                    };
                    attempts.push(body.messages.map((message) => message.localId));
                    for (const message of body.messages) {
                        if (!delivered.has(message.localId))
                            delivered.set(message.localId, decode(message.content));
                    }
                    if (loseAnswer) {
                        loseAnswer = false;
                        throw new Error("The relay accepted this batch but its answer was lost.");
                    }
                    return Response.json({ ok: true });
                }
                return await server.fetch(input, init);
            }) as typeof fetch,
            operations,
            sessionId: SESSION_ID,
            socket: (id) => {
                const socket = new FakeSocket();
                sockets.set(id, socket);
                return socket;
            },
            sync,
            version: "1.2.3",
        });
        try {
            await session.settle();
            await sync.advanceRemoteSequence(store.context, AGENT_ID, 999, 2_000);
            const messages = Array.from({ length: 123 }, (_, index) => ({
                localId: `queued-${index}`,
                payload: { index },
            }));
            const eventId = "01900000-0000-7000-8000-000000000001";
            await sync.backfillHistory(store.context, AGENT_ID, [], undefined, 2_000);
            await sync.projectEvent(store.context, {
                agentId: AGENT_ID,
                eventId,
                messages,
                now: 3_000,
            });
            const before = await sync.readSession(store.context, AGENT_ID);
            missing = true;
            await session.settle();
            expect(await sync.pending(store.context, AGENT_ID, 200)).toHaveLength(123);
            await session.settle();
            expect([...delivered]).toEqual(
                messages.map((message) => [message.localId, message.payload]),
            );
            expect(attempts.map((batch) => batch.length)).toEqual([50, 50, 50, 23]);
            expect(attempts[0]).toEqual(attempts[1]);
            expect(await sync.pending(store.context, AGENT_ID, 200)).toEqual([]);
            expect(await sync.readSession(store.context, AGENT_ID)).toMatchObject({
                ...before,
                lastRemoteSeq: 0,
                remoteSessionId: "remote-rebound",
                updatedAt: expect.any(Number),
            });
            expect(attachments).toHaveLength(2);
            expect(attachments[1]).toMatchObject({
                tag: attachments[0]!.tag,
                dataEncryptionKey: attachments[0]!.dataEncryptionKey,
                machineId: "machine-1",
            });
            expect(sockets.get("remote-1")!.connected).toBe(false);
            expect(
                sockets.get("remote-rebound")!.emittedValues("update-metadata")[0],
            ).toMatchObject({ expectedVersion: 17 });
            expect(calls.some((call) => call.kind === "replaceRemoteSession")).toBe(false);
            expect(
                server.requests.filter(
                    (request) =>
                        request.method === "GET" && request.url.includes("remote-rebound/messages"),
                ),
            ).toEqual([
                expect.objectContaining({
                    url: `${SERVER}/v3/sessions/remote-rebound/messages?after_seq=0&limit=100`,
                }),
            ]);
        } finally {
            await session.close();
        }
    });
});

describe("a session Happy holds under another data key", () => {
    const DATA_KEY_AGENT = "agent-data-key";
    const DATA_KEY_SESSION = "session-data-key";
    const DATA_KEY_CONFIGURATION: HappyConnectionConfiguration = {
        ...CONFIGURATION,
        credentials: {
            encryption: {
                machineKey: new Uint8Array(32).fill(3),
                publicKey: new Uint8Array(32).fill(9),
                type: "dataKey",
            },
            token: "token",
        },
    };
    /** A data key some earlier daemon wrapped for this account; this daemon does not hold it. */
    const FOREIGN_DATA_KEY = Buffer.alloc(105, 4).toString("base64");

    interface RemoteSession {
        createdAt: number;
        dataEncryptionKey: string | null;
        id: string;
        metadata: string;
    }

    /** Happy's create-by-tag: a known tag answers with the session and data key it already has. */
    function taggedServer(existing: Record<string, RemoteSession>) {
        const sessions = new Map(Object.entries(existing));
        const created: { dataEncryptionKey: string; metadata: string; tag: string }[] = [];
        const deleted: string[] = [];
        let next = 0;
        const handler = async (input: string | URL, init: RequestInit = {}) => {
            const url = typeof input === "string" ? input : input.toString();
            const method = init.method ?? "GET";
            const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
            if (url.endsWith("/v1/sessions") && method === "POST") {
                const known = sessions.get(body.tag);
                if (known !== undefined) {
                    return Response.json({ session: { ...known, metadataVersion: 3 } });
                }
                created.push(body);
                const session = {
                    createdAt: Date.now(),
                    dataEncryptionKey: body.dataEncryptionKey,
                    id: `remote-new-${String(++next)}`,
                    metadata: body.metadata,
                };
                sessions.set(body.tag, session);
                return Response.json({ session: { ...session, metadataVersion: 0 } });
            }
            if (method === "DELETE") {
                deleted.push(decodeURIComponent(url.slice(url.lastIndexOf("/") + 1)));
                return Response.json({ success: true });
            }
            if (url.includes("/messages") && method === "GET") {
                return Response.json({ hasMore: false, messages: [] });
            }
            return Response.json({ ok: true });
        };
        return { created, deleted, fetch: handler as unknown as typeof fetch };
    }

    function encodeWith(key: string, value: unknown): string {
        return Buffer.from(
            encryptHappyPayload(new Uint8Array(Buffer.from(key, "base64")), "dataKey", value),
        ).toString("base64");
    }

    async function attach(remoteSessionId?: string) {
        const now = Date.now();
        const row = await sync.ensureSession(
            store.context,
            {
                agentId: DATA_KEY_AGENT,
                credentialFingerprint: createHappyAccountFingerprint(
                    DATA_KEY_CONFIGURATION.credentials,
                    DATA_KEY_CONFIGURATION.serverUrl,
                ),
                encryptionKeyBase64: KEY,
                encryptionVariant: "dataKey",
                sessionId: DATA_KEY_SESSION,
            },
            now,
        );
        if (remoteSessionId !== undefined) {
            await sync.setRemoteSession(store.context, DATA_KEY_AGENT, remoteSessionId, now);
        }
        return row;
    }

    function dataKeyClient(server: { fetch: typeof fetch }, operations: HappySessionOperations) {
        return new HappySessionClient({
            agentId: DATA_KEY_AGENT,
            configuration: DATA_KEY_CONFIGURATION,
            context: store.context,
            fetch: server.fetch,
            operations,
            sessionId: DATA_KEY_SESSION,
            socket: () => new FakeSocket(),
            sync,
            version: "1.2.3",
        });
    }

    it.each([false, true])(
        "retains the full queue and original data key when reattaching (foreign key=%s)",
        async (foreignKey) => {
            await attach();
            const { calls, operations } = fakeOperations();
            let missing = false;
            const posted: { tag: string; dataEncryptionKey: string; metadata: string }[] = [];
            const sent: { localId: string; content: string }[] = [];
            const session = dataKeyClient(
                {
                    fetch: (async (input, init = {}) => {
                        const url = new URL(String(input));
                        if (url.pathname === "/v1/sessions") {
                            const body = JSON.parse(String(init.body));
                            posted.push(body);
                            return Response.json({
                                session: {
                                    id: missing ? "remote-new" : "remote-old",
                                    metadata: body.metadata,
                                    dataEncryptionKey:
                                        missing && foreignKey
                                            ? FOREIGN_DATA_KEY
                                            : body.dataEncryptionKey,
                                    metadataVersion: 1,
                                },
                            });
                        }
                        if (missing && url.pathname === "/v3/sessions/remote-old/messages")
                            return Response.json({ error: "Session not found" }, { status: 404 });
                        if (url.pathname.endsWith("/messages") && init.method === "POST") {
                            sent.push(...JSON.parse(String(init.body)).messages);
                            return Response.json({ ok: true });
                        }
                        return Response.json({ messages: [], hasMore: false });
                    }) as typeof fetch,
                },
                operations,
            );
            try {
                await session.settle();
                const messages = Array.from({ length: 73 }, (_, index) => ({
                    localId: `key-${index}`,
                    payload: { index },
                }));
                await sync.enqueue(store.context, DATA_KEY_AGENT, messages, Date.now());
                const before = await sync.readSession(store.context, DATA_KEY_AGENT);
                missing = true;
                await session.settle();
                expect(posted).toHaveLength(2);
                expect(posted[1]).toMatchObject({
                    tag: posted[0]!.tag,
                    dataEncryptionKey: posted[0]!.dataEncryptionKey,
                });
                const after = await sync.readSession(store.context, DATA_KEY_AGENT);
                expect(after).toMatchObject({
                    encryptionKeyBase64: before!.encryptionKeyBase64,
                    dataEncryptionKeyBase64: before!.dataEncryptionKeyBase64,
                    tag: before!.tag,
                });
                expect(calls.some((call) => call.kind === "replaceRemoteSession")).toBe(false);
                if (foreignKey) {
                    await session.settle();
                    expect(posted).toHaveLength(2);
                    expect(await sync.pending(store.context, DATA_KEY_AGENT, 100)).toHaveLength(73);
                    expect(after).toEqual(before);
                    expect(sent).toEqual([]);
                } else {
                    expect(sent.map((message) => message.localId)).toEqual(
                        messages.map((message) => message.localId),
                    );
                    expect(
                        sent.map((message) =>
                            decryptHappyPayload(
                                new Uint8Array(Buffer.from(KEY, "base64")),
                                "dataKey",
                                new Uint8Array(Buffer.from(message.content, "base64")),
                            ),
                        ),
                    ).toEqual(messages.map((message) => message.payload));
                    expect(await sync.pending(store.context, DATA_KEY_AGENT, 100)).toEqual([]);
                }
            } finally {
                await session.close();
            }
        },
    );

    it("binds every new session's tag to its key", async () => {
        const row = await attach();
        expect(row.tag).toBe(happySessionTag(DATA_KEY_SESSION, KEY));
        expect(happySessionTag(DATA_KEY_SESSION, REPLACEMENT_KEY)).not.toBe(row.tag);
    });

    it("publishes afresh under a new tag when its tag answers with another key", async () => {
        const row = await attach();
        const server = taggedServer({
            [row.tag]: {
                // Created after the local record, so only the recorded key can tell it apart.
                createdAt: Date.now() + 60_000,
                dataEncryptionKey: FOREIGN_DATA_KEY,
                id: "remote-old",
                // The daemon kept writing metadata with its own key, so this alone looks healthy.
                metadata: encodeWith(KEY, { path: "/home/steve/projects/rig" }),
            },
        });
        const { calls, operations } = fakeOperations();
        const session = dataKeyClient(server, operations);
        await session.settle();

        expect(server.deleted).toEqual(["remote-old"]);
        expect(calls.filter((call) => call.kind === "replaceRemoteSession")).toHaveLength(1);
        const current = await sync.readSession(store.context, DATA_KEY_AGENT);
        expect(current).toMatchObject({
            encryptionKeyBase64: REPLACEMENT_KEY,
            remoteSessionId: "remote-new-1",
            tag: happySessionTag(DATA_KEY_SESSION, REPLACEMENT_KEY),
        });
        expect(server.created).toHaveLength(1);
        expect(server.created[0]).toMatchObject({
            dataEncryptionKey: current?.dataEncryptionKeyBase64,
            tag: current?.tag,
        });
        expect(
            decryptHappyPayload(
                new Uint8Array(Buffer.from(REPLACEMENT_KEY, "base64")),
                "dataKey",
                new Uint8Array(Buffer.from(server.created[0]!.metadata, "base64")),
            ),
        ).toMatchObject({ path: "/home/steve/projects/rig" });

        // A later connection recognizes the session it made by the key it recorded.
        await session.close();
        const again = dataKeyClient(server, fakeOperations().operations);
        await again.settle();
        expect(server.deleted).toEqual(["remote-old"]);
        expect(server.created).toHaveLength(1);
        await again.close();
    });

    it("repairs a session bound before its key was recorded when Happy made it earlier", async () => {
        const row = await attach("remote-old");
        const server = taggedServer({
            [row.tag]: {
                createdAt: row.createdAt - 86_400_000,
                dataEncryptionKey: FOREIGN_DATA_KEY,
                id: "remote-old",
                metadata: encodeWith(KEY, { path: "/home/steve/projects/rig" }),
            },
        });
        const session = dataKeyClient(server, fakeOperations().operations);
        await session.settle();
        expect(server.deleted).toEqual(["remote-old"]);
        expect(await sync.readSession(store.context, DATA_KEY_AGENT)).toMatchObject({
            remoteSessionId: "remote-new-1",
            tag: happySessionTag(DATA_KEY_SESSION, REPLACEMENT_KEY),
        });
        await session.close();
    });

    it("keeps a healthy bound session and records the key Happy holds for it", async () => {
        const row = await attach("remote-own");
        const ownKey = Buffer.alloc(105, 5).toString("base64");
        const server = taggedServer({
            [row.tag]: {
                createdAt: row.createdAt + 50,
                dataEncryptionKey: ownKey,
                id: "remote-own",
                metadata: encodeWith(KEY, { path: "/home/steve/projects/rig" }),
            },
        });
        const { calls, operations } = fakeOperations();
        const session = dataKeyClient(server, operations);
        await session.settle();
        expect(server.deleted).toEqual([]);
        expect(calls.some((call) => call.kind === "replaceRemoteSession")).toBe(false);
        expect(await sync.readSession(store.context, DATA_KEY_AGENT)).toMatchObject({
            dataEncryptionKeyBase64: ownKey,
            encryptionKeyBase64: KEY,
            remoteSessionId: "remote-own",
            tag: row.tag,
        });
        await session.close();
    });

    it("retires an unreadable session by deleting it, without publishing a replacement", async () => {
        const row = await attach("remote-old");
        const server = taggedServer({
            [row.tag]: {
                createdAt: row.createdAt - 86_400_000,
                dataEncryptionKey: FOREIGN_DATA_KEY,
                id: "remote-old",
                metadata: encodeWith(KEY, { path: "/home/steve/projects/rig" }),
            },
        });
        const { calls, operations } = fakeOperations();
        await dataKeyClient(server, operations).archive();
        expect(server.deleted).toEqual(["remote-old"]);
        expect(server.created).toEqual([]);
        expect(calls.some((call) => call.kind === "replaceRemoteSession")).toBe(false);
        expect(
            (await sync.readSession(store.context, DATA_KEY_AGENT))?.remoteSessionId,
        ).toBeUndefined();
    });

    it("replaces a session whose metadata does not decrypt", async () => {
        const row = await attach("remote-old");
        const server = taggedServer({
            [row.tag]: {
                createdAt: row.createdAt + 50,
                dataEncryptionKey: FOREIGN_DATA_KEY,
                id: "remote-old",
                metadata: encodeWith(Buffer.alloc(32, 1).toString("base64"), { path: "/" }),
            },
        });
        const session = dataKeyClient(server, fakeOperations().operations);
        await session.settle();
        expect(server.deleted).toEqual(["remote-old"]);
        await session.close();
    });
});
