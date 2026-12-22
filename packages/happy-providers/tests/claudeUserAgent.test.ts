import { testContext } from "./testContext.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ClaudeAuthTokenCredential } from "@/vendors/claude/ClaudeAuthTokenCredential.js";
import { ClaudeProvider } from "@/vendors/claude/ClaudeProvider.js";
import type { ClaudeSdkQuery } from "@/vendors/claude/ClaudeSession.js";

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("Claude user agent", () => {
    it("identifies Happy via entrypoint and client app without overwriting the native user agent", async () => {
        const { env } = await runOnce({});

        expect(env?.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
        expect(env?.CLAUDE_CODE_ENTRYPOINT).toBe("happy");
        expect(env?.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("happy");
    });

    it("replaces an inherited host entrypoint and client app with Happy defaults", async () => {
        for (const inherited of ["sdk-ts", "sdk-cli", "cli", "claude-desktop"]) {
            vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", inherited);
            vi.stubEnv("CLAUDE_AGENT_SDK_CLIENT_APP", "other-client/1.0");
            const { env } = await runOnce({ useProcessEnv: true });

            expect(env?.CLAUDE_CODE_ENTRYPOINT).toBe("happy");
            expect(env?.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("happy");
        }
    });

    it("preserves an explicit caller client app while keeping entrypoint as happy", async () => {
        vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
        const { env } = await runOnce({
            env: {
                CLAUDE_CODE_ENTRYPOINT: "cli",
                CLAUDE_AGENT_SDK_CLIENT_APP: "happy/2026.12.2",
            },
        });

        expect(env?.CLAUDE_CODE_ENTRYPOINT).toBe("happy");
        expect(env?.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("happy/2026.12.2");
        expect(env?.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    });

    it("identifies the caller through the header Claude Code applies last", async () => {
        const { env } = await runOnce({ userAgent: "rig/1.2.3" });

        expect(env?.ANTHROPIC_CUSTOM_HEADERS).toBe("User-Agent: rig/1.2.3");
        expect(env?.CLAUDE_CODE_ENTRYPOINT).toBe("happy");
        expect(env?.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("happy");
    });

    it("adds the user agent to the custom headers the caller already set", async () => {
        const { env } = await runOnce({
            env: { ANTHROPIC_CUSTOM_HEADERS: "X-Trace: on" },
            userAgent: "rig/1.2.3",
        });

        expect(env?.ANTHROPIC_CUSTOM_HEADERS).toBe("X-Trace: on\nUser-Agent: rig/1.2.3");
    });
});

async function runOnce(options: {
    env?: NodeJS.ProcessEnv;
    useProcessEnv?: boolean;
    userAgent?: string;
}): Promise<{ env: NodeJS.ProcessEnv | undefined }> {
    const credential = await ClaudeAuthTokenCredential.tryLoad({ authToken: "test-token" });
    if (credential === null) throw new Error("Expected test credential.");
    let env: NodeJS.ProcessEnv | undefined;
    const provider = new ClaudeProvider({
        credential,
        ...(options.useProcessEnv === true
            ? {}
            : { env: { PATH: process.env.PATH, ...options.env } }),
        model: "sonnet[1m]",
        query: ((parameters: { options?: { env?: NodeJS.ProcessEnv } }) => {
            env = parameters.options?.env;
            async function* messages() {
                yield {
                    type: "result",
                    subtype: "success",
                    result: "OK",
                    session_id: "user-agent-session",
                    uuid: "user-agent-result",
                };
            }
            const generator = messages();
            return Object.assign(generator, { close: () => {} });
        }) as unknown as ClaudeSdkQuery,
        ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
    });
    const session = await provider.session("user-agent-session", {
        instructions: "",
        tools: [],
    });
    try {
        for await (const _event of session.run(testContext, {
            context: {
                instructions: "",
                messages: [
                    {
                        role: "user",
                        content: [{ type: "text" as const, text: "Hello." }],
                    },
                ],
            },
        })) {
            // Draining the stream is what performs the SDK query under test.
        }
    } finally {
        session.destroy();
    }
    return { env };
}
