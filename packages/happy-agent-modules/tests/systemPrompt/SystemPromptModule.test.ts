import {
    withAgentConfig,
    type AgentModel,
    type AgentModuleAgent,
    type AgentModuleScope,
    type MaybePromise,
} from "@slopus/happy-agent-base";
import type { ProviderModelCompatibilityType } from "@slopus/happy-providers";
import { Value } from "@sinclair/typebox/value";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { describe, expect, it } from "vitest";

import { AGENTS_MD_SPEC } from "../../sources/systemPrompt/AgentsMd.js";
import {
    SystemPromptModule,
    MAX_SYSTEM_PROMPT_OUTPUT_BYTES,
    MAX_SYSTEM_PROMPT_AVAILABLE_MODELS,
    systemPromptSelectionSchema,
} from "../../sources/systemPrompt/SystemPromptModule.js";
import { systemPromptIdentitySchema } from "../../sources/systemPrompt/SystemPromptIdentity.js";
import {
    systemPromptAvailableModelSchema,
    systemPromptAvailableModelsSchema,
} from "../../sources/systemPrompt/SystemPromptAvailableModel.js";
import { systemPromptForModel } from "../../sources/systemPrompt/impl/systemPromptForModel.js";
import { claude_opus_5_6_system_prompt } from "../../sources/systemPrompt/prompts/claude/claude_opus_5_6_system_prompt.js";
import { claude_sonnet_5_6_system_prompt } from "../../sources/systemPrompt/prompts/claude/claude_sonnet_5_6_system_prompt.js";
import { FakeCompute } from "../compute/support/FakeCompute.js";
import { resolveModuleHooks } from "../support/moduleHooks.js";
import { catalogModel, systemPromptWorld } from "./support/systemPromptWorld.js";

const ctx: Context = createRootContext();
const testEnvironment = {
    osVersion: "25.5.0",
    platform: "darwin" as const,
    workingDirectory: "/workspace",
    shell: "/bin/zsh",
};
const twoModelCatalog: readonly AgentModel[] = [
    catalogModel("Claude Opus", "anthropic/opus-5", "anthropic"),
    catalogModel("Codex", "openai/gpt-5.6-sol", "openai"),
];

/** A scope naming only what the module reads: which model the agent is running on. */
function scopeOf(
    model: string | undefined,
    providerKind: ProviderModelCompatibilityType | undefined,
): AgentModuleScope {
    const agent: AgentModuleAgent = {
        effort: undefined,
        id: "agent",
        metadata: undefined,
        model,
        permissionMode: "auto",
        provider: "provider",
        providerKind,
        tier: undefined,
    };
    return { agent } as AgentModuleScope;
}

function contextWithEnvironment(environment = testEnvironment): Context {
    return withAgentConfig(ctx, { environment });
}

/** A module whose configuration serves exactly the catalog a test names. */
async function moduleWithCatalog(models: readonly AgentModel[] = []): Promise<{
    readonly module: SystemPromptModule;
    readonly docsHome: string;
    readonly instructions: (promptCtx: Context, scope: AgentModuleScope) => MaybePromise<string>;
}> {
    const world = await systemPromptWorld({ models });
    const hooks = await resolveModuleHooks(ctx, world.module);
    return {
        module: world.module,
        docsHome: world.config.configuration.paths.docsHome,
        instructions: hooks.instructions!,
    };
}

describe("SystemPromptModule", () => {
    it("uses Terra's published instructions rather than Sol's or the Codex fallback", () => {
        const terra = systemPromptForModel({ model: "openai/gpt-6.1-terra" });
        expect(terra).toContain(
            "State the intended action directly. Avoid adding what you won't do, what will remain unchanged",
        );
        expect(terra).not.toContain("Avoid unnecessary apologies and self-blame.");
        expect(terra).not.toBe(systemPromptForModel({ model: "openai/gpt-6.1-sol" }));
        expect(terra).not.toBe(systemPromptForModel({ providerKind: "codex" }));
        expect(terra).not.toContain("functions.exec`");
        expect(terra).not.toContain("# Plugins");
    });

    it("gives GPT-6.3 Astra its own Codex instructions", () => {
        const astra = systemPromptForModel({ model: "openai/gpt-6.3-astra" });
        expect(astra.startsWith("{{identity}}, an agent based on GPT-6.")).toBe(true);
        expect(astra).toContain("As {{name}}, you are a curious, thoughtful collaborator");
        expect(astra).toContain("In prose, do not use semicolons.");
        expect(astra).toContain('listed in the "# Skills" section.');
        expect(astra).not.toBe(systemPromptForModel({ model: "openai/gpt-6.1-sol" }));
        expect(astra).not.toBe(systemPromptForModel({ model: "openai/gpt-6.2-astra" }));
        expect(astra).not.toContain("send_message_to_user_async");
        expect(astra).not.toContain("ALL_TOOLS");
        expect(astra).not.toContain("# Plugins");
    });

    it("gives GPT-6.2 the Codex fallback until Codex publishes a 6.2 template", () => {
        for (const model of ["openai/gpt-6.2-sol", "openai/gpt-6.2-astra"]) {
            expect(systemPromptForModel({ model })).toBe(
                systemPromptForModel({ providerKind: "codex" }),
            );
        }
    });

    it("gives each model the prompt it was written for", async () => {
        const { instructions } = await moduleWithCatalog();

        const opus5 = await instructions(ctx, scopeOf("anthropic/opus-5", "claude"));
        const opus48 = await instructions(ctx, scopeOf("anthropic/opus-4-8", "claude"));
        const codex = await instructions(ctx, scopeOf("openai/gpt-5.6-sol", "codex"));

        expect(opus5).toContain("mid-conversation system turns");
        expect(opus48).not.toContain("mid-conversation system turns");
        expect(opus5).not.toBe(opus48);
        expect(codex).not.toBe(opus5);
        expect(codex.length).toBeGreaterThan(0);
    });

    it("follows the model rather than the provider it is served through", async () => {
        const { instructions } = await moduleWithCatalog();

        expect(await instructions(ctx, scopeOf("anthropic/opus-5", "bedrock"))).toBe(
            await instructions(ctx, scopeOf("anthropic/opus-5", "claude")),
        );
        expect(await instructions(ctx, scopeOf("xai/grok-build", "grok"))).toBe(
            await instructions(ctx, scopeOf("xai/grok-4.5", "grok")),
        );
        expect(await instructions(ctx, scopeOf("xai/grok-4.7", "grok"))).toBe(
            await instructions(ctx, scopeOf("xai/grok-4.5", "grok")),
        );
    });

    it("falls back to the provider's family when the model is unknown or absent", async () => {
        const { instructions } = await moduleWithCatalog();

        expect(await instructions(ctx, scopeOf("openai/gpt-9-unreleased", "codex"))).toBe(
            await instructions(ctx, scopeOf("openai/gpt-5.6-sol", "codex")),
        );
        expect(await instructions(ctx, scopeOf(undefined, "grok"))).toBe(
            await instructions(ctx, scopeOf("xai/grok-4.5", "grok")),
        );
    });

    it("falls back to the simple prompt when nothing was written for the model", async () => {
        const { instructions } = await moduleWithCatalog();

        const unknown = await instructions(ctx, scopeOf("mystery/model", "gym"));

        expect(unknown).toContain("You are an expert coding assistant.");
        expect(unknown.startsWith("You are Happy Agent, built by Happy")).toBe(true);
        expect(await instructions(ctx, scopeOf(undefined, undefined))).toBe(unknown);
    });

    it("names Happy Agent in every prompt and leaves no identity marker behind", async () => {
        const { instructions } = await moduleWithCatalog();
        const [claudePrompt, codexPrompt] = await Promise.all([
            instructions(ctx, scopeOf("anthropic/opus-5", "claude")),
            instructions(ctx, scopeOf("openai/gpt-5.6-sol", "codex")),
        ]);

        for (const prompt of [claudePrompt, codexPrompt]) {
            expect(prompt.startsWith("You are Happy Agent, built by Happy")).toBe(true);
            expect(prompt).not.toContain("{{identity}}");
            expect(prompt).not.toContain("{{name}}");
        }
        expect(codexPrompt).toContain("As Happy Agent,");
    });

    it.each(["opus", "sonnet"])(
        "uses the dedicated %s 5.6 prompt on Claude and Bedrock with Happy's identity",
        async (family) => {
            const model = `anthropic/${family}-5-6`;
            const { instructions } = await moduleWithCatalog();
            const template = systemPromptForModel({ model });
            const expected =
                family === "opus" ? claude_opus_5_6_system_prompt : claude_sonnet_5_6_system_prompt;
            expect(template).toBe(expected);
            expect(template.startsWith("{{identity}}\n")).toBe(true);
            expect(template === systemPromptForModel({ providerKind: "claude" })).toBe(false);
            expect(template === systemPromptForModel({ model: `anthropic/${family}-5-5` })).toBe(
                false,
            );
            expect(template).not.toMatch(
                /# (?:Session-specific guidance|Memory|Environment)|Memory, notes and feedback|\/fast|games|token count|You are Claude Code/iu,
            );
            for (const provider of ["claude", "bedrock"] as const) {
                const rendered = await instructions(ctx, scopeOf(model, provider));
                expect(
                    rendered.startsWith(
                        template.replace("{{identity}}", "You are Happy Agent, built by Happy"),
                    ),
                ).toBe(true);
                expect(rendered).not.toContain("{{identity}}");
            }
        },
    );

    it("mentions no vendor feature Happy Agent does not have", () => {
        const selections = [
            ...[
                "anthropic/fable-5-2",
                "anthropic/fable-5-1",
                "anthropic/fable-5",
                "anthropic/opus-4-8",
                "anthropic/opus-5-6",
                "anthropic/opus-5-5",
                "anthropic/opus-5",
                "anthropic/sonnet-5-6",
                "anthropic/sonnet-5-5",
                "anthropic/sonnet-5",
                "openai/gpt-6.2-sol",
                "openai/gpt-6.3-astra",
                "openai/gpt-6.2-astra",
                "openai/gpt-6.1-sol",
                "openai/gpt-6.1-terra",
                "openai/gpt-6-sol",
                "xai/grok-4.5",
            ].map((model) => ({ model })),
            ...(["claude", "codex", "grok"] as const).map((providerKind) => ({ providerKind })),
            {},
        ];
        const unsupported = [
            /codex_apps|app:\/\/|Connectors/u,
            /plugin/iu,
            /functions\.exec/u,
            /request_user_input_async/u,
            /skills\.(?:list|read)|orchestrator|skill:\/\/|Skill roots|aliased path|\$SkillName/u,
            /\bmemory\b/iu,
            /interactive visual|inline visualization/iu,
            /hook/iu,
            /TaskCreate/u,
            /`monitor`/u,
        ];

        for (const selection of selections) {
            const prompt = systemPromptForModel(selection);
            for (const pattern of unsupported) {
                expect(prompt, `${JSON.stringify(selection)} ${pattern}`).not.toMatch(pattern);
            }
        }
        // Skill guidance names the section the skills module actually writes.
        expect(systemPromptForModel({ model: "openai/gpt-6.1-sol" })).toContain(
            'listed in the "# Skills" section.',
        );
        expect(systemPromptForModel({ providerKind: "codex" })).toContain(
            "listed in the “# Skills” section.",
        );
    });

    it("gives a foreign agent the same prompt as a model naming no vendor", () => {
        expect(systemPromptForModel({ model: "claude-code/opus", providerKind: "foreign" })).toBe(
            systemPromptForModel({}),
        );
        expect(systemPromptForModel({ model: "acp/agent", providerKind: "claude" })).toBe(
            systemPromptForModel({ providerKind: "claude" }),
        );
    });

    it("appends the machine environment and every configured model route", async () => {
        const { instructions } = await moduleWithCatalog(twoModelCatalog);

        const prompt = await instructions(
            contextWithEnvironment(),
            scopeOf("anthropic/opus-5", "claude"),
        );

        expect(prompt).toContain("# Environment");
        expect(prompt).toContain("- Primary working directory: /workspace");
        expect(prompt).toContain("- Platform: darwin");
        expect(prompt).toContain("- Shell: /bin/zsh");
        expect(prompt).toContain("- OS version: 25.5.0");
        expect(prompt).toContain("- Current model: Claude Opus (`anthropic/opus-5`)");
        expect(prompt).toContain("- Current provider: `provider`");
        expect(prompt).toContain("- Happy Agent documentation: ");
        expect(prompt).toContain("/.happy/docs/README.md");
        expect(prompt).toContain(
            "- Happy design system: When the user asks for a temporary page unrelated to their work, or asks to use the Happy design system, read and follow ",
        );
        expect(prompt).toContain("/.happy/docs/DESIGN.md");
        expect(prompt).toContain(
            "- Scratch directory: `.context/` in the working directory. Strongly prefer it",
        );
        expect(prompt).toContain(
            "- By default the user sees only the last message you send before stopping;",
        );
        expect(prompt).toContain(
            "- When the project is a Git folder, a workspace and a worktree are the same thing:",
        );
        expect(prompt).not.toContain("## Available models");
    });

    it("omits the environment section when the context has no environment", async () => {
        const { module, instructions } = await moduleWithCatalog(twoModelCatalog);
        const selection = { model: "anthropic/opus-5", providerKind: "claude" as const };

        const prompt = await instructions(ctx, scopeOf(selection.model, selection.providerKind));

        expect(prompt).toBe([module.promptFor(selection), AGENTS_MD_SPEC].join("\n\n"));
        expect(prompt).not.toContain("# Environment");
    });

    it("omits blank shell and an empty configured catalog", async () => {
        const { instructions } = await moduleWithCatalog();
        const prompt = await instructions(
            contextWithEnvironment({ ...testEnvironment, shell: "" }),
            scopeOf("anthropic/opus-5", "claude"),
        );

        expect(prompt).not.toContain("- Shell:");
        expect(prompt).not.toContain("## Available models");
        expect(prompt).toContain("- Current model: `anthropic/opus-5`");
    });

    it("renders the complete legacy environment text in its exact order", async () => {
        const { docsHome, module, instructions } = await moduleWithCatalog(twoModelCatalog);
        const selection = { model: "anthropic/opus-5", providerKind: "claude" as const };
        const expectedEnvironment = [
            "# Environment",
            "- Primary working directory: /workspace",
            "- Platform: darwin",
            "- Shell: /bin/zsh",
            "- OS version: 25.5.0",
            "- Current model: Claude Opus (`anthropic/opus-5`)",
            "- Current provider: `provider`",
            `- Happy Agent documentation: ${docsHome}/README.md`,
            `- Happy design system: When the user asks for a temporary page unrelated to their work, or asks to use the Happy design system, read and follow ${docsHome}/DESIGN.md.`,
            "- Scratch directory: `.context/` in the working directory. Strongly prefer it for temporary files, throwaway scripts, and notes or instructions for other agents; keep it gitignored (add the entry if missing) unless there is a real reason not to, and never commit it.",
            "- By default the user sees only the last message you send before stopping; earlier messages are collapsed. Include all essential information in that last message.",
            '- Happy Desktop renders LaTeX math in messages with KaTeX: inline `$…$` or `\\(…\\)`, display `$$…$$` or `\\[…\\]`; put environments such as `aligned` or `pmatrix` inside display delimiters. Prices like "$5 and $10" stay text, `\\$` is a literal dollar, and math inside code is not rendered.',
            "- When the project is a Git folder, a workspace and a worktree are the same thing: creating a workspace creates a new worktree, and deleting a workspace archives it.",
        ].join("\n");

        expect(
            await instructions(
                contextWithEnvironment(),
                scopeOf(selection.model, selection.providerKind),
            ),
        ).toBe([module.promptFor(selection), expectedEnvironment, AGENTS_MD_SPEC].join("\n\n"));
    });

    it("refuses a configured catalog past the item or Unicode UTF-8 bounds", async () => {
        const plainModel = catalogModel("Model", "model", "provider");
        const scope = scopeOf("anthropic/opus-5", "claude");
        const maximumModels = Array.from(
            { length: MAX_SYSTEM_PROMPT_AVAILABLE_MODELS },
            () => plainModel,
        );
        await expect(
            (await moduleWithCatalog(maximumModels)).instructions(contextWithEnvironment(), scope),
        ).resolves.toContain("# Environment");

        const tooManyModels = Array.from(
            { length: MAX_SYSTEM_PROMPT_AVAILABLE_MODELS + 1 },
            () => plainModel,
        );
        await expect(
            (await moduleWithCatalog(tooManyModels)).instructions(contextWithEnvironment(), scope),
        ).rejects.toThrow("System prompt available models are invalid");

        await expect(
            (await moduleWithCatalog([catalogModel("bad\nname", "id", "provider")])).instructions(
                contextWithEnvironment(),
                scope,
            ),
        ).rejects.toThrow("System prompt available models are invalid");
    });

    it("fits a maximal AGENTS.md chain into the remaining UTF-8 prompt budget", async () => {
        const compute = new FakeCompute("/workspace/packages/app");
        compute.directories.add("/workspace/.git");
        const document = "界".repeat(32_000);
        compute.write("/workspace/AGENTS_SECURITY.md", document);
        compute.write("/workspace/AGENTS.md", document);
        compute.write("/workspace/packages/AGENTS.md", document);
        compute.write("/workspace/packages/app/AGENTS.md", document);
        const world = await systemPromptWorld({
            globalInstructions: "界".repeat(131_072),
            compute: async () => compute,
        });
        const hooks = await resolveModuleHooks(ctx, world.module);

        // A large environment leaves AGENTS.md only part of the budget.
        const prompt = await hooks.instructions!(
            contextWithEnvironment({ ...testEnvironment, osVersion: "x".repeat(512_000) }),
            scopeOf("anthropic/opus-5", "claude"),
        );

        expect(new TextEncoder().encode(prompt).byteLength).toBeLessThanOrEqual(
            MAX_SYSTEM_PROMPT_OUTPUT_BYTES,
        );
        expect(prompt).toContain("omitted to stay within the system prompt byte limit.");
    });

    it("enforces the combined prompt output byte bound after appending the environment", async () => {
        const environmentCtx = contextWithEnvironment({
            ...testEnvironment,
            osVersion: "x".repeat(MAX_SYSTEM_PROMPT_OUTPUT_BYTES),
        });
        const { instructions } = await moduleWithCatalog();

        await expect(
            instructions(environmentCtx, scopeOf("anthropic/opus-5", "claude")),
        ).rejects.toThrow("The system prompt exceeds the configured output bound");
    });

    it("keeps the catalog it first published and validates its bounded contract", async () => {
        const models = [catalogModel("Claude Opus", "anthropic/opus-5", "anthropic")];
        const { instructions } = await moduleWithCatalog(models);
        const environmentCtx = contextWithEnvironment();
        const scope = scopeOf("anthropic/opus-5", "claude");

        expect(await instructions(environmentCtx, scope)).toContain(
            "- Current model: Claude Opus (`anthropic/opus-5`)",
        );
        (models[0] as { name: string }).name = "Mutated";
        expect(await instructions(environmentCtx, scope)).toContain(
            "- Current model: Claude Opus (`anthropic/opus-5`)",
        );

        expect(
            Value.Check(systemPromptAvailableModelSchema, {
                name: "Model",
                id: "model",
                providerId: "provider",
                unexpected: true,
            }),
        ).toBe(false);
        expect(
            Value.Check(systemPromptAvailableModelsSchema, [
                { name: "Model", id: "model", providerId: "provider" },
            ]),
        ).toBe(true);
        expect(
            Value.Check(systemPromptAvailableModelsSchema, [
                ...Array.from({ length: MAX_SYSTEM_PROMPT_AVAILABLE_MODELS + 1 }, () => ({
                    name: "Model",
                    id: "model",
                    providerId: "provider",
                })),
            ]),
        ).toBe(false);
    });

    it("takes only modules and keeps the identity contract closed", async () => {
        const world = await systemPromptWorld();

        expect(SystemPromptModule.length).toBe(2);
        expect(world.module.name).toBe("system-prompt");
        expect(
            Value.Check(systemPromptIdentitySchema, {
                name: "Scout",
                prompt: "{{identity}}",
            }),
        ).toBe(false);
        expect(
            Value.Check(systemPromptIdentitySchema, {
                name: "Scout\u0000",
                prompt: "You are Scout",
            }),
        ).toBe(false);
        expect(
            Value.Check(systemPromptIdentitySchema, {
                name: "Scout",
                prompt: "You are Scout",
                unexpected: true,
            }),
        ).toBe(false);
    });

    it("validates public model selection and keeps the selector provider-neutral", () => {
        expect(
            Value.Check(systemPromptSelectionSchema, {
                model: undefined,
                providerKind: "codex",
            }),
        ).toBe(true);
        expect(
            Value.Check(systemPromptSelectionSchema, {
                model: "x".repeat(257),
            }),
        ).toBe(false);
        expect(
            Value.Check(systemPromptSelectionSchema, {
                model: "openai/gpt-5.6-sol",
                extra: "not accepted",
            }),
        ).toBe(false);
        expect(() => systemPromptForModel({ providerKind: "not-a-provider" } as never)).toThrow(
            "System prompt model selection is invalid",
        );
        expect(() => systemPromptForModel({ model: "\u0000" } as never)).toThrow(
            "System prompt model selection is invalid",
        );
        expect(systemPromptForModel({ model: "__proto__" })).toContain(
            "You are an expert coding assistant.",
        );
        expect(systemPromptForModel({ model: "anthropic/fable-5-1" })).toContain(
            "This iteration of Claude is Claude Fable 5.1",
        );
        expect(systemPromptForModel({ model: "anthropic/fable-5-1" })).toContain(
            "Knowledge cutoff: June 2026.",
        );
        // Claude Code gives Opus 5.5 the short Opus prompt plus the pronoun guidance; the Fable
        // identity paragraph and the knowledge cutoff never appear in it.
        const opus55 = systemPromptForModel({ model: "anthropic/opus-5-5" });
        expect(opus55).toContain("When you use a pronoun for someone");
        expect(opus55).toContain("Before deleting or overwriting, look at the target. Report");
        expect(opus55).not.toContain("This iteration of Claude is");
        expect(opus55).not.toContain("Knowledge cutoff");
        expect(opus55).not.toContain("# Reporting outcomes");
        // Sonnet 5.5 is the first Sonnet on Claude Code's lean prompt, so it no longer receives
        // the long Sonnet 5 prompt; its text matches Opus 5.5's.
        const sonnet55 = systemPromptForModel({ model: "anthropic/sonnet-5-5" });
        expect(sonnet55).toBe(opus55);
        expect(sonnet55).not.toBe(systemPromptForModel({ model: "anthropic/sonnet-5" }));
        expect(sonnet55).not.toContain("# Doing tasks");
        // Fable 5.2 gets Claude Code 2.1.321's lean prompt with its own identity and training note.
        const fable52 = systemPromptForModel({ model: "anthropic/fable-5-2" });
        expect(fable52).toContain("This iteration of Claude is Claude Fable 5.2");
        expect(fable52).toContain("The training of Fable 5.2 and Mythos 5.2 included measures");
        expect(fable52).toContain("# Finishing work");
        expect(fable52).not.toContain("Fable 5.1");
        expect(fable52).not.toContain("# Memory");
        expect(fable52).not.toContain("Hooks may intercept");
        expect(fable52).not.toContain("games");
        // GPT-6.1 Sol has Codex's own GPT-6 instructions; the other Codex models keep the GPT-5.6
        // prompt they share.
        const gpt61Sol = systemPromptForModel({ model: "openai/gpt-6.1-sol" });
        expect(gpt61Sol.startsWith("{{identity}}, an agent based on GPT-6. ")).toBe(true);
        expect(gpt61Sol).toContain("# When to ask the user for permission");
        expect(gpt61Sol).toContain("As {{name}}, you are a curious, thoughtful collaborator");
        expect(gpt61Sol).not.toContain("Codex, an agent");
        expect(systemPromptForModel({ model: "openai/gpt-6-sol" })).toBe(
            systemPromptForModel({ providerKind: "codex" }),
        );
    });
});
