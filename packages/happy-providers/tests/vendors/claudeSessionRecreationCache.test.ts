import { testContext } from "../testContext.js";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { query as claudeSdkQuery } from "@anthropic-ai/claude-agent-sdk";

import type { SessionMessage } from "@/core/SessionContext.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import { assistantMessageFromEvents } from "@/core/SessionAssistantMessageAccumulator.js";
import { ClaudeAuthTokenCredential } from "@/vendors/claude/ClaudeAuthTokenCredential.js";
import { ClaudeOAuthCredential } from "@/vendors/claude/ClaudeOAuthCredential.js";
import { ClaudeSession } from "@/vendors/claude/ClaudeSession.js";

/**
 * Anthropic addresses its cache by prefix content, so a session that is destroyed and rebuilt only
 * keeps its cache if it reproduces the very same bytes. Rebuilding replays the conversation instead
 * of continuing the live one, which is where a turn can quietly lose the reasoning it was signed
 * with. These tests compare the request a rebuilt session sends against the request the surviving
 * session sends for the same turn: equal prefixes hit, and any dropped block shows up as a diff.
 */
describe("Claude session recreation cache", () => {
    it("preserves the complete cache prefix including signed reasoning after recreation", async () => {
        await withServer("anthropic/opus-4-8", async (harness) => {
            const liveSession = harness.session();
            const first = await harness.run(liveSession, [user("Refactor the parser.")]);
            const replayed = replayContext(first.events);
            const originalHistory = structuredClone(replayed);

            // The surviving session continues its live query; the rebuilt one has to replay.
            const continued = await harness.run(liveSession, [
                ...replayed,
                user("Now update the tests."),
            ]);
            liveSession.destroy();
            const recreated = await harness.run(harness.session(), [
                ...replayed,
                user("Now update the tests."),
            ]);

            expect(reasoningBlocks(continued.request)).toHaveLength(1);
            expect(reasoningBlocks(recreated.request)).toEqual(reasoningBlocks(continued.request));
            expect(cachePrefix(recreated.request)).toEqual(cachePrefix(continued.request));
            expect(replayed).toEqual(originalHistory);
        });
    }, 15_000);

    // Claude Code renders the model's marketing name and knowledge cutoff into the environment
    // message after the first prompt. A rebuilt session only keeps the cache prefix when Rig's
    // copy of that identity matches the CLI's for the model in use.
    it.each([
        "anthropic/opus-5-5",
        "anthropic/opus-5",
        "anthropic/sonnet-5-5",
        "anthropic/sonnet-5",
        "anthropic/fable-5-2",
        "anthropic/fable-5-1",
        "anthropic/fable-5",
    ])(
        "reproduces the environment message the CLI writes for %s",
        async (model) => {
            await withServer(model, async (harness) => {
                const liveSession = harness.session();
                const first = await harness.run(liveSession, [user("Refactor the parser.")]);
                const replayed = replayContext(first.events);
                const continued = await harness.run(liveSession, [
                    ...replayed,
                    user("Now update the tests."),
                ]);
                liveSession.destroy();
                const recreated = await harness.run(harness.session(), [
                    ...replayed,
                    user("Now update the tests."),
                ]);

                const environment = continued.request.messages[1];
                expect(environment?.role).toBe("system");
                expect(JSON.stringify(environment)).toContain("You are powered by the model named");
                expect(cachePrefix(recreated.request)).toEqual(cachePrefix(continued.request));
            });
        },
        15_000,
    );

    it.each(["opus", "sonnet"])(
        "sends %s 5.6 and preserves signed thinking after a rebuild",
        async (family) => {
            await withServer(`anthropic/${family}-5-6`, async (harness) => {
                const live = harness.session();
                const first = await harness.run(live, [user("Refactor the parser.")]);
                expect(first.request.model).toBe(`claude-${family}-5-6`);
                const messages = [...replayContext(first.events), user("Now update the tests.")];
                const continued = await harness.run(live, messages);
                live.destroy();
                const rebuilt = await harness.run(harness.session(), messages);
                expect(rebuilt.request.model).toBe(`claude-${family}-5-6`);
                expect(reasoningBlocks(rebuilt.request)).toHaveLength(1);
                expect(cachePrefix(rebuilt.request)).toEqual(cachePrefix(continued.request));
            });
        },
        15_000,
    );

    it("names a million-token model without its context suffix, as the CLI does", async () => {
        await withServer("anthropic/haiku-5-5", async (harness) => {
            const liveSession = harness.session();
            const first = await harness.run(liveSession, [user("Refactor the parser.")]);
            const replayed = replayContext(first.events);
            const continued = await harness.run(liveSession, [
                ...replayed,
                user("Now update the tests."),
            ]);
            liveSession.destroy();
            const recreated = await harness.run(harness.session(), [
                ...replayed,
                user("Now update the tests."),
            ]);

            expect(JSON.stringify(continued.request.messages[1])).toContain(
                "You are powered by the model named Haiku 5.5. The exact model ID is claude-haiku-5-5. Assistant knowledge cutoff is June 2026.",
            );
            expect(cachePrefix(recreated.request)).toEqual(cachePrefix(continued.request));
        });
    }, 15_000);

    // With an account login the CLI announces the account's email address before the first user
    // message, and with a login shell other than zsh or bash it names both the shell it runs
    // commands in and the login shell. Each one alone moves the rebuilt request off the cache.
    it.each([
        { name: "an account login", account: "ada@example.com", shell: "/bin/bash" },
        { name: "a fish login shell", account: undefined, shell: "/opt/homebrew/bin/fish" },
        {
            name: "an account login and a fish login shell",
            account: "ada@example.com",
            shell: "/opt/homebrew/bin/fish",
        },
    ])(
        "keeps the cache prefix after recreation with $name",
        async ({ account, shell }) => {
            await withServer(
                "anthropic/opus-5-5",
                async (harness) => {
                    const liveSession = harness.session();
                    const first = await harness.run(liveSession, [user("Refactor the parser.")]);
                    const messages = [
                        ...replayContext(first.events),
                        user("Now update the tests."),
                    ];
                    const continued = await harness.run(liveSession, messages);
                    liveSession.destroy();
                    const recreated = await harness.run(harness.session(), messages);

                    const live = JSON.stringify(continued.request.messages);
                    if (account !== undefined) expect(live).toContain(account);
                    if (shell.endsWith("fish") && process.platform !== "win32") {
                        expect(live).toContain("(login shell: fish)");
                    }
                    expect(cachePrefix(recreated.request)).toEqual(cachePrefix(continued.request));
                },
                { ...(account === undefined ? {} : { account }), shell },
            );
        },
        15_000,
    );
});

function user(content: string): SessionMessage {
    return { role: "user", content: [{ type: "text", text: content }] };
}

/** Rebuilds the transcript the way the caller does, from the events the run emitted. */
function replayContext(events: readonly SessionEvent[]): SessionMessage[] {
    const assistant = assistantMessageFromEvents(events);
    if (assistant === undefined) throw new Error("Missing reconstructed assistant message.");
    return [user("Refactor the parser."), assistant];
}

interface CapturedRequest {
    model: string;
    messages: Array<{ role: string; content: unknown }>;
    system: unknown;
    tools: unknown;
}

function cachePrefix(request: CapturedRequest) {
    return {
        system: request.system,
        tools: request.tools,
        messages: request.messages,
    };
}

function reasoningBlocks(request: CapturedRequest): unknown[] {
    return request.messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content.filter(isReasoningBlock) : [],
    );
}

function isReasoningBlock(value: unknown): boolean {
    return (
        typeof value === "object" &&
        value !== null &&
        "type" in value &&
        (value.type === "thinking" || value.type === "redacted_thinking")
    );
}

async function withServer(
    model: string,
    scenario: (harness: {
        run: (
            session: ClaudeSession,
            messages: SessionMessage[],
        ) => Promise<{ events: SessionEvent[]; request: CapturedRequest }>;
        session: () => ClaudeSession;
    }) => Promise<void>,
    login: { account?: string; shell?: string } = {},
): Promise<void> {
    const cwd = await mkdtemp(join(tmpdir(), "rig-claude-recreation-"));
    const configDir = await mkdtemp(join(tmpdir(), "rig-claude-recreation-config-"));
    const requests: CapturedRequest[] = [];
    const server = createServer(async (request, response) => {
        if (
            request.method !== "POST" ||
            !request.url?.startsWith("/v1/messages") ||
            request.url.includes("/count_tokens")
        ) {
            response.writeHead(404, { "content-type": "application/json" });
            response.end('{"type":"error","error":{"type":"not_found_error"}}');
            return;
        }
        requests.push(JSON.parse((await readBody(request)).toString("utf8")) as CapturedRequest);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(THINKING_RESPONSE);
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new Error("Missing Claude recreation server port.");
    }
    if (login.account !== undefined) {
        await writeFile(
            join(configDir, ".claude.json"),
            JSON.stringify({ oauthAccount: { emailAddress: login.account } }),
        );
    }
    const credential =
        login.account === undefined
            ? await ClaudeAuthTokenCredential.tryLoad({ authToken: "recreation-token" })
            : await ClaudeOAuthCredential.tryLoad({ oauthToken: "recreation-token" });
    if (credential === null) throw new Error("Expected a Claude test credential.");
    const env = {
        ...process.env,
        ANTHROPIC_API_KEY: "must-be-cleared",
        CLAUDE_CODE_OAUTH_TOKEN: "must-also-be-cleared",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
        CLAUDE_CODE_OVERRIDE_DATE: "2000-01-01",
        CLAUDE_CONFIG_DIR: configDir,
        TZ: "UTC",
        ...(login.shell === undefined ? {} : { SHELL: login.shell }),
    };
    const sessions: ClaudeSession[] = [];
    try {
        await scenario({
            run: async (session, messages) => {
                const sent = requests.length;
                const events: SessionEvent[] = [];
                for await (const event of session.run(testContext, {
                    context: {
                        instructions: "You are a careful engineer.",
                        messages,
                    },
                })) {
                    events.push(event);
                }
                const request = requests.at(-1);
                if (request === undefined || requests.length === sent)
                    throw new Error("The run sent no request.");
                return { events, request };
            },
            session: () => {
                // Every session shares one id, because a rebuild is the same conversation resumed.
                const session = new ClaudeSession("<SESSION_ID>", {
                    instructions: "You are a careful engineer.",
                    credential,
                    // Not this process's own, so a replay that ignored it would miss the cache.
                    cwd,
                    env,
                    model,
                    query: claudeSdkQuery,
                    tools: [],
                });
                sessions.push(session);
                return session;
            },
        });
    } finally {
        for (const session of sessions) session.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(cwd, { force: true, recursive: true });
        await rm(configDir, { force: true, recursive: true });
    }
}

const THINKING_RESPONSE = toSse([
    {
        type: "message_start",
        message: {
            id: "msg_recreation",
            type: "message",
            role: "assistant",
            model: "claude-opus-4-8",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 12, output_tokens: 1 },
        },
    },
    {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
    },
    {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "The parser entry point is misnamed." },
    },
    {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "GOLDEN_SIGNATURE" },
    },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Renamed the entry point." },
    },
    { type: "content_block_stop", index: 1 },
    {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 9 },
    },
    { type: "message_stop" },
]);

function toSse(events: readonly unknown[]): string {
    return events
        .map(
            (event) =>
                `event: ${(event as { type?: string }).type ?? "message"}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join("");
}

function readBody(request: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        request.once("end", () => resolve(Buffer.concat(chunks)));
        request.once("error", reject);
    });
}
