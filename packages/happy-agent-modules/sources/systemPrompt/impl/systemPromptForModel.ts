import { Value } from "@sinclair/typebox/value";

import { claude_fable_5_2_system_prompt } from "../prompts/claude/claude_fable_5_2_system_prompt.js";
import { claude_fable_5_1_system_prompt } from "../prompts/claude/claude_fable_5_1_system_prompt.js";
import { claude_fable_5_system_prompt } from "../prompts/claude/claude_fable_5_system_prompt.js";
import { claude_opus_4_8_system_prompt } from "../prompts/claude/claude_opus_4_8_system_prompt.js";
import { claude_opus_5_6_system_prompt } from "../prompts/claude/claude_opus_5_6_system_prompt.js";
import { claude_opus_5_5_system_prompt } from "../prompts/claude/claude_opus_5_5_system_prompt.js";
import { claude_opus_5_system_prompt } from "../prompts/claude/claude_opus_5_system_prompt.js";
import { claude_sonnet_5_6_system_prompt } from "../prompts/claude/claude_sonnet_5_6_system_prompt.js";
import { claude_sonnet_5_5_system_prompt } from "../prompts/claude/claude_sonnet_5_5_system_prompt.js";
import { claude_sonnet_5_system_prompt } from "../prompts/claude/claude_sonnet_5_system_prompt.js";
import { codex_agent_instructions } from "../prompts/codex/codex_agent_instructions.js";
import { codex_gpt_6_1_sol_instructions } from "../prompts/codex/codex_gpt_6_1_sol_instructions.js";
import { codex_gpt_6_1_terra_instructions } from "../prompts/codex/codex_gpt_6_1_terra_instructions.js";
import { codex_gpt_6_3_astra_instructions } from "../prompts/codex/codex_gpt_6_3_astra_instructions.js";
import { grok_4_5_system_prompt } from "../prompts/grok/grok_4_5_system_prompt.js";
import { kimi_k3_system_prompt } from "../prompts/kimi/kimi_k3_system_prompt.js";
import { glm_5_3_system_prompt } from "../prompts/glm/glm_5_3_system_prompt.js";
import { simple_system_prompt } from "../prompts/simple/simple_system_prompt.js";
import {
    systemPromptSelectionSchema,
    type SystemPromptSelection,
} from "../SystemPromptSelection.js";

/** The prompt each model that has one of its own is written for. */
const promptsByModel: Readonly<Record<string, string>> = Object.freeze({
    "anthropic/opus-5-6": claude_opus_5_6_system_prompt,
    "anthropic/opus-5-5": claude_opus_5_5_system_prompt,
    "anthropic/opus-5": claude_opus_5_system_prompt,
    "anthropic/sonnet-5-6": claude_sonnet_5_6_system_prompt,
    "anthropic/sonnet-5-5": claude_sonnet_5_5_system_prompt,
    "anthropic/sonnet-5": claude_sonnet_5_system_prompt,
    "anthropic/fable-5-2": claude_fable_5_2_system_prompt,
    "anthropic/fable-5-1": claude_fable_5_1_system_prompt,
    "anthropic/fable-5": claude_fable_5_system_prompt,
    "anthropic/opus-4-8": claude_opus_4_8_system_prompt,
    "openai/gpt-6.3-astra": codex_gpt_6_3_astra_instructions,
    "openai/gpt-6.1-sol": codex_gpt_6_1_sol_instructions,
    "openai/gpt-6.1-terra": codex_gpt_6_1_terra_instructions,
    "moonshotai/kimi-k3": kimi_k3_system_prompt,
    "zai/glm-5.3": glm_5_3_system_prompt,
});

/** What a model family is told when no single model of it was written for. */
const promptsByVendor: Readonly<Record<"claude" | "codex" | "grok", string>> = Object.freeze({
    claude: claude_opus_5_system_prompt,
    codex: codex_agent_instructions,
    grok: grok_4_5_system_prompt,
});

/** Which vendor a model ID belongs to, which is what its prefix says. */
const vendorsByModelPrefix: readonly (readonly [string, "claude" | "codex" | "grok"])[] =
    Object.freeze([
        ["anthropic/", "claude"],
        ["openai/", "codex"],
        ["xai/", "grok"],
    ]);

/**
 * The prompt a model is written for, with its identity markers still in place.
 *
 * A model with a prompt of its own gets that one. Anything else falls back to the family it
 * belongs to: the model ID names the vendor even when the provider does not — a Claude model
 * served through Bedrock is still a Claude model — so the ID is consulted first, and the kind of
 * provider only when the ID says nothing. A model belonging to no known family gets the simple
 * prompt, so every model is told how to behave rather than none at all.
 */
export function systemPromptForModel(selection: SystemPromptSelection): string {
    if (!Value.Check(systemPromptSelectionSchema, selection)) {
        throw new Error("System prompt model selection is invalid.");
    }
    // An OpenAI-compatible endpoint is given Claude Code's tools, so it is told Claude Code's
    // non-Claude lean prompt whatever its gateway model ID resembles.
    if (selection.providerKind === "openai_compatible") return glm_5_3_system_prompt;
    const model = selection.model;
    if (model !== undefined) {
        if (Object.hasOwn(promptsByModel, model)) return promptsByModel[model]!;
        for (const [prefix, vendor] of vendorsByModelPrefix) {
            if (model.startsWith(prefix)) return promptsByVendor[vendor];
        }
    }
    const kind = selection.providerKind;
    if (kind === "claude" || kind === "codex" || kind === "grok") return promptsByVendor[kind];
    return simple_system_prompt;
}
