import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SessionStore } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClaudeCodeCredential } from "@/vendors/claude/ClaudeCodeCredential.js";
import { ClaudeSession, type ClaudeSdkQuery } from "@/vendors/claude/ClaudeSession.js";
import * as claudeAuth from "@/vendors/claude/impl/auth.js";
import { claudeSessionAttachments } from "@/vendors/claude/impl/claudeSessionAttachments.js";
import { testContext } from "../testContext.js";

// 00:41 UTC on Oct 21 2026 is still 5:41pm on Oct 20 in Los Angeles.
const AFTER_UTC_MIDNIGHT = new Date(Date.UTC(2026, 9, 21, 0, 41));

function recordedDate(env: NodeJS.ProcessEnv, now = AFTER_UTC_MIDNIGHT): string | undefined {
    const date = claudeSessionAttachments({
        cwd: tmpdir(),
        env,
        model: "anthropic/opus-5-5",
        now,
    }).find((attachment) => attachment.type === "date");
    return date?.type === "date" ? date.date : undefined;
}

describe("Claude session date attachment", () => {
    it("records the date in the time zone the CLI is started with, not this process's", () => {
        expect(recordedDate({ TZ: "UTC" })).toBe("2026-10-21");
        expect(recordedDate({ TZ: "America/Los_Angeles" })).toBe("2026-10-20");
        expect(recordedDate({ TZ: ":Asia/Tokyo" })).toBe("2026-10-21");
    });

    it("falls back to UTC for a zone the CLI cannot resolve, as its runtime does", () => {
        expect(recordedDate({ TZ: "" })).toBe("2026-10-21");
        expect(recordedDate({ TZ: "Not/AZone" })).toBe("2026-10-21");
    });

    it("uses the shared system zone when the CLI inherits no TZ", () => {
        const now = AFTER_UTC_MIDNIGHT;
        const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
        expect(recordedDate({}, now)).toBe(local);
    });
});

describe("Claude session context attachment", () => {
    let configDir: string;

    beforeEach(async () => {
        configDir = await mkdtemp(join(tmpdir(), "claude-session-context-"));
        await writeAccount(configDir, "ada@example.com");
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(configDir, { force: true, recursive: true });
    });

    function recordedContext(env: NodeJS.ProcessEnv): unknown {
        return claudeSessionAttachments({
            cwd: tmpdir(),
            env: { CLAUDE_CONFIG_DIR: configDir, ...env },
            model: "claude-opus-5-5[1m]",
        }).find((attachment) => attachment.type === "session_context");
    }

    it("stays empty when a key, token, or socket stands in for the account login", () => {
        expect(recordedContext({})).toMatchObject({
            context: { userEmail: expect.stringContaining("ada@example.com") },
        });
        const empty = { type: "session_context", context: {} };
        expect(recordedContext({ ANTHROPIC_API_KEY: "key" })).toEqual(empty);
        expect(recordedContext({ ANTHROPIC_AUTH_TOKEN: "token" })).toEqual(empty);
        expect(recordedContext({ ANTHROPIC_UNIX_SOCKET: "/run/api.sock" })).toEqual(empty);
    });

    it("reads the home the CLI is started with when no configuration directory is set", () => {
        expect(
            recordedContext({
                CLAUDE_CONFIG_DIR: undefined,
                HOME: configDir,
                USERPROFILE: configDir,
            }),
        ).toMatchObject({ context: { userEmail: expect.stringContaining("ada@example.com") } });
    });

    it.each(["{}", "not json", '{"oauthAccount":{"emailAddress":""}}'])(
        "stays empty when the configuration names no account: %s",
        async (configuration) => {
            await writeFile(join(configDir, ".claude.json"), configuration);
            expect(recordedContext({})).toEqual({ type: "session_context", context: {} });
        },
    );

    // A native login is bound to the directory it was discovered in, whatever the session's
    // environment says, so the account must come from there too.
    it("names the account of the selected native login", async () => {
        const otherDir = await mkdtemp(join(tmpdir(), "claude-session-context-other-"));
        try {
            await writeAccount(otherDir, "grace@example.com");
            vi.spyOn(claudeAuth, "readClaudeCodeOAuthToken").mockResolvedValue("synthetic");
            const credential = await ClaudeCodeCredential.tryLoad({ configDir, env: {} });
            if (credential === null) throw new Error("Missing synthetic native credential.");
            let store: SessionStore | undefined;
            const session = new ClaudeSession("native-account", {
                credential,
                env: { CLAUDE_CONFIG_DIR: otherDir },
                instructions: "",
                model: "anthropic/opus-5-5",
                query: (({ options }) => {
                    store = options?.sessionStore;
                    throw new Error("Fixture stops before any native process starts.");
                }) as ClaudeSdkQuery,
                tools: [],
            });
            for await (const _event of session.run(testContext, {
                context: {
                    instructions: "",
                    messages: [
                        { role: "user", content: [{ type: "text", text: "Hello." }] },
                        { role: "assistant", content: [{ type: "text", text: "Hi." }] },
                        { role: "user", content: [{ type: "text", text: "Continue." }] },
                    ],
                },
            })) {
                // Drain the deliberate pre-spawn failure.
            }
            // The store answers only for its own session, whose ID is private to it.
            const sdkSessionId = (session as unknown as { sdkSessionId: string }).sdkSessionId;
            const replayed = JSON.stringify(
                await store?.load({ projectKey: "project", sessionId: sdkSessionId }),
            );
            expect(replayed).toContain("ada@example.com");
            expect(replayed).not.toContain("grace@example.com");
        } finally {
            await rm(otherDir, { force: true, recursive: true });
        }
    });
});

async function writeAccount(directory: string, emailAddress: string): Promise<void> {
    await writeFile(
        join(directory, ".claude.json"),
        JSON.stringify({ oauthAccount: { emailAddress } }),
    );
}
