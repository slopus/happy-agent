import { describe, expect, it } from "vitest";

import { resolveBedrockModelId } from "@/vendors/bedrock/impl/resolveBedrockModelId.js";
import { resolveClaudeModelId } from "@/vendors/claude/impl/resolveClaudeModelId.js";
import { resolveCodexModelId } from "@/vendors/codex/impl/resolveCodexModelId.js";
import { resolveCodexSessionModelId } from "@/vendors/codex/impl/resolveCodexSessionModelId.js";
import { resolveGrokModelId } from "@/vendors/grok/impl/resolveGrokModelId.js";

describe("Rig model IDs", () => {
    it.each([
        [resolveClaudeModelId, "anthropic/sonnet-5-5", "claude-sonnet-5-5[1m]"],
        [resolveClaudeModelId, "anthropic/haiku-5-5", "claude-haiku-5-5[1m]"],
        [resolveClaudeModelId, "anthropic/sonnet-5", "claude-sonnet-5[1m]"],
        [resolveClaudeModelId, "anthropic/fable-5-2", "claude-fable-5-2[1m]"],
        [resolveClaudeModelId, "anthropic/fable-5-1", "claude-fable-5-1[1m]"],
        [resolveClaudeModelId, "anthropic/fable-5", "claude-fable-5[1m]"],
        [resolveClaudeModelId, "anthropic/opus-5-6", "claude-opus-5-6[1m]"],
        [resolveClaudeModelId, "anthropic/sonnet-5-6", "claude-sonnet-5-6[1m]"],
        [resolveClaudeModelId, "anthropic/opus-5-5", "claude-opus-5-5[1m]"],
        [resolveClaudeModelId, "anthropic/opus-5", "claude-opus-5[1m]"],
        [resolveClaudeModelId, "anthropic/opus-4-8", "claude-opus-4-8[1m]"],
        [resolveBedrockModelId, "anthropic/fable-5-2", "anthropic.claude-fable-5-2"],
        [resolveBedrockModelId, "anthropic/fable-5-1", "anthropic.claude-fable-5-1"],
        [resolveBedrockModelId, "anthropic/opus-5-6", "anthropic.claude-opus-5-6"],
        [resolveBedrockModelId, "anthropic/sonnet-5-6", "anthropic.claude-sonnet-5-6"],
        [resolveBedrockModelId, "anthropic/opus-5-5", "anthropic.claude-opus-5-5"],
        [resolveBedrockModelId, "anthropic/opus-5", "anthropic.claude-opus-5"],
        [resolveCodexModelId, "openai/gpt-6.3-astra", "gpt-6.3-astra"],
        [resolveCodexModelId, "openai/gpt-6.2-astra", "gpt-6.2-astra"],
        [resolveCodexModelId, "openai/gpt-6.2-sol", "gpt-6.2-sol"],
        [resolveCodexModelId, "openai/gpt-6.1-sol", "gpt-6.1-sol"],
        [resolveCodexModelId, "openai/gpt-6.1-terra", "gpt-6.1-terra"],
        [resolveCodexModelId, "openai/gpt-6-astra", "gpt-6-astra"],
        [resolveCodexModelId, "openai/gpt-6-sol", "gpt-6-sol"],
        [resolveCodexModelId, "openai/gpt-6-luna", "gpt-6-luna"],
        [resolveCodexModelId, "openai/gpt-5.6-sol", "gpt-5.6-sol"],
        [resolveGrokModelId, "xai/grok-4.7", "grok-4.7"],
        [resolveGrokModelId, "xai/grok-4.6", "grok-4.6"],
        [resolveGrokModelId, "xai/grok-4.5", "grok-4.5"],
        [resolveBedrockModelId, "anthropic/sonnet-5-5", "anthropic.claude-sonnet-5-5"],
        [resolveBedrockModelId, "anthropic/sonnet-5", "anthropic.claude-sonnet-5"],
        [resolveBedrockModelId, "openai/gpt-6.3-astra", "openai.gpt-6.3-astra"],
        [resolveBedrockModelId, "openai/gpt-6.2-astra", "openai.gpt-6.2-astra"],
        [resolveBedrockModelId, "openai/gpt-6.2-sol", "openai.gpt-6.2-sol"],
        [resolveBedrockModelId, "openai/gpt-6-astra", "openai.gpt-6-astra"],
        [resolveBedrockModelId, "openai/gpt-6-sol", "openai.gpt-6-sol"],
        [resolveBedrockModelId, "openai/gpt-6-luna", "openai.gpt-6-luna"],
        [resolveBedrockModelId, "openai/gpt-5.6-sol", "openai.gpt-5.6-sol"],
    ])("resolves %s", (resolve, modelId, expected) => {
        expect(resolve(modelId)).toBe(expected);
    });

    it("leaves native model IDs unchanged", () => {
        expect(resolveCodexModelId("custom-model")).toBe("custom-model");
    });

    it("maps Codex session model IDs to the credential's wire form", () => {
        // Bedrock keeps the dotted v1 id so tools ship over the v1 contract; native
        // Codex uses the bare v2 name.
        expect(resolveCodexSessionModelId("openai/gpt-5.6-sol", true)).toBe("openai.gpt-5.6-sol");
        expect(resolveCodexSessionModelId("openai/gpt-5.6-sol", false)).toBe("gpt-5.6-sol");
        expect(resolveCodexSessionModelId("openai/gpt-6-astra", true, "runtime")).toBe(
            "global.openai.gpt-6-astra",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6-sol", true, "runtime")).toBe(
            "global.openai.gpt-6-sol",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6-luna", true, "runtime")).toBe(
            "global.openai.gpt-6-luna",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6.2-astra", true, "runtime")).toBe(
            "global.openai.gpt-6.2-astra",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6.2-sol", true, "runtime")).toBe(
            "global.openai.gpt-6.2-sol",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6.2-sol", true, "mantle")).toBe(
            "openai.gpt-6.2-sol",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6.2-sol", false)).toBe("gpt-6.2-sol");
        expect(resolveCodexSessionModelId("openai/gpt-6.3-astra", true, "runtime")).toBe(
            "global.openai.gpt-6.3-astra",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6.3-astra", true, "mantle")).toBe(
            "openai.gpt-6.3-astra",
        );
        expect(resolveCodexSessionModelId("openai/gpt-6.3-astra", false)).toBe("gpt-6.3-astra");
    });
});
