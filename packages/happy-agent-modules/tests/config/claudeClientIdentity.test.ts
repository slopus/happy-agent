import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AnthropicProvider } from "@slopus/happy-providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConfigModule } from "../../sources/config/index.js";
import {
    foreignAgentRoutes,
    foreignAgentStart,
} from "../../sources/config/impl/createForeignAgentProvider.js";
import {
    claudeClientIdentityEnvironment,
    happyClaudeClientApp,
    withClaudeClientIdentity,
} from "../../sources/config/impl/withClaudeClientIdentity.js";
import { testConfigRootedAt } from "../support/configModule.js";

const roots: string[] = [];
let root: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "claude-client-identity-"));
    roots.push(root);
    const claudeHome = join(root, "claude");
    await mkdir(claudeHome, { recursive: true });
    for (const name of [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
    ])
        vi.stubEnv(name, "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", claudeHome);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "token-for-test");
    // Simulate a daemon launched inside another Claude session.
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
    vi.stubEnv("CLAUDE_AGENT_SDK_CLIENT_APP", "other-client/1.0");
});

afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

describe("withClaudeClientIdentity", () => {
    it("formats the client app with and without a version", () => {
        expect(happyClaudeClientApp()).toBe("happy");
        expect(happyClaudeClientApp("   ")).toBe("happy");
        expect(happyClaudeClientApp("2026.12.2")).toBe("happy/2026.12.2");
    });

    it("sets entrypoint and client app", () => {
        expect(claudeClientIdentityEnvironment("2026.12.2")).toEqual({
            CLAUDE_AGENT_SDK_CLIENT_APP: "happy/2026.12.2",
            CLAUDE_CODE_ENTRYPOINT: "happy",
        });
        expect(withClaudeClientIdentity({ HOME: "/home/alex" }, "2026.12.2")).toEqual({
            CLAUDE_AGENT_SDK_CLIENT_APP: "happy/2026.12.2",
            CLAUDE_CODE_ENTRYPOINT: "happy",
            HOME: "/home/alex",
        });
    });

    it("replaces inherited entrypoint and client app values without mutating input", () => {
        for (const inherited of ["sdk-ts", "sdk-cli", "claude-desktop", "cli"]) {
            const env = {
                CLAUDE_AGENT_SDK_CLIENT_APP: "other/0.1",
                CLAUDE_CODE_ENTRYPOINT: inherited,
            };
            const updated = withClaudeClientIdentity(env, "2026.12.2");
            expect(updated.CLAUDE_CODE_ENTRYPOINT).toBe("happy");
            expect(updated.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("happy/2026.12.2");
            expect(env.CLAUDE_CODE_ENTRYPOINT).toBe(inherited);
            expect(env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("other/0.1");
        }
    });
});

describe("Claude client identity in ConfigModule", () => {
    it("identifies Happy on Happy's own Claude loop over inherited host values", async () => {
        const config = await claudeConfig();
        const env = await claudeSessionEnvironment(config);
        expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("happy");
        expect(env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe(`happy/${config.configuration.version}`);
        expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("token-for-test");
        expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe("");
    });

    it("identifies Happy on the Claude Code harness and preserves explicit harness env overrides", async () => {
        const harnesses = "[harnesses.claude_code]\n[harnesses.codex_cli]\n[providers.codex]\n";
        const start = async (toml: string, harness: string) => {
            const config = await claudeConfig(toml);
            const route = foreignAgentRoutes(config.configuration).find(
                (candidate) => candidate.harnessId === harness,
            );
            if (route === undefined) throw new Error(`Expected a ${harness} route.`);
            return { env: foreignAgentStart(route).env, version: config.configuration.version };
        };

        const claude = await start(harnesses, "claude_code");
        expect(claude.env).toMatchObject({
            CLAUDE_AGENT_SDK_CLIENT_APP: `happy/${claude.version}`,
            CLAUDE_CODE_ENTRYPOINT: "happy",
        });

        const codex = await start(harnesses, "codex_cli");
        expect(codex.env).not.toHaveProperty("CLAUDE_CODE_ENTRYPOINT");
        expect(codex.env).not.toHaveProperty("CLAUDE_AGENT_SDK_CLIENT_APP");

        const overridden = await start(
            [
                "[harnesses.claude_code]",
                'env = { CLAUDE_AGENT_SDK_CLIENT_APP = "custom/9.9", CLAUDE_CODE_ENTRYPOINT = "custom" }',
            ].join("\n"),
            "claude_code",
        );
        expect(overridden.env).toMatchObject({
            CLAUDE_AGENT_SDK_CLIENT_APP: "custom/9.9",
            CLAUDE_CODE_ENTRYPOINT: "custom",
        });
    });
});

async function claudeConfig(extra = ""): Promise<ConfigModule> {
    return await testConfigRootedAt(
        root,
        `[providers]\ndefault_enable = false\n[providers.claude]\nenabled = true\n${extra}`,
    );
}

async function claudeSessionEnvironment(config: ConfigModule): Promise<NodeJS.ProcessEnv> {
    const provider = await config.providers.resolve("claude", "anthropic/sonnet-5");
    if (!(provider instanceof AnthropicProvider)) throw new Error("Expected a Claude provider.");
    const session = await provider.session("claude-client-identity", {
        instructions: "",
        tools: [],
    });
    try {
        if (!("env" in session)) throw new Error("Expected a Claude Code session.");
        return session.env as NodeJS.ProcessEnv;
    } finally {
        await session.destroy();
    }
}
