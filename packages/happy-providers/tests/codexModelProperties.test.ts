import { describe, expect, it } from "vitest";

import { createCodexCliRequest } from "@/vendors/codex/impl/createCodexCliRequest.js";
import { codexModelsShareConfiguration } from "@/vendors/codex/impl/codexModelsShareConfiguration.js";
import { getCodexModelProperties } from "@/vendors/codex/impl/getCodexModelProperties.js";
import { isCodexV2Model } from "@/vendors/codex/impl/isCodexV2Model.js";
import { resolveCodexReasoningEffort } from "@/vendors/codex/impl/resolveCodexReasoningEffort.js";

describe("Codex model properties", () => {
    it("uses OpenAI's published GPT-6.1 Terra subscription profile", () => {
        expect(getCodexModelProperties("gpt-6.1-terra")).toEqual({
            compactionHash: "3000",
            contextWindow: 500_000,
            defaultEffort: "low",
            responsesLite: true,
        });
        expect(resolveCodexReasoningEffort("gpt-6.1-terra", undefined)).toBe("low");
        expect(isCodexV2Model("gpt-6.1-terra")).toBe(true);
        expect(codexModelsShareConfiguration("gpt-6.1-terra", "gpt-6.1-terra")).toBe(true);
        for (const other of ["gpt-6.1-sol", "gpt-5.6-terra"]) {
            expect(codexModelsShareConfiguration("gpt-6.1-terra", other)).toBe(false);
            expect(codexModelsShareConfiguration(other, "gpt-6.1-terra")).toBe(false);
        }
    });

    it("uses GPT-6 Astra's native Codex defaults and request profiles", () => {
        expect(getCodexModelProperties("gpt-6-astra")).toEqual({
            compactionHash: "3000",
            contextWindow: 272_000,
            defaultEffort: "low",
            responsesLite: true,
        });
        expect(resolveCodexReasoningEffort("gpt-6-astra", undefined)).toBe("low");
        expect(isCodexV2Model("gpt-6-astra")).toBe(true);

        const request = createCodexCliRequest({
            clientMetadata: {},
            context: { instructions: "Astra instructions.", messages: [] },
            effort: "low",
            model: "gpt-6-astra",
            promptCacheKey: "astra-session",
            tools: [],
        });

        expect(request).toMatchObject({
            model: "gpt-6-astra",
            parallel_tool_calls: false,
            reasoning: { context: "all_turns", effort: "low" },
            text: { verbosity: "low" },
            input: [
                {
                    type: "message",
                    role: "developer",
                    content: [{ type: "input_text", text: "Astra instructions." }],
                },
            ],
        });
        expect(request).not.toHaveProperty("instructions");
        expect(request).not.toHaveProperty("tools");

        const standardRequest = createCodexCliRequest({
            clientMetadata: {},
            context: { instructions: "Astra instructions.", messages: [] },
            effort: "low",
            model: "gpt-6-astra",
            parallelToolCalls: true,
            promptCacheKey: "astra-session",
            tools: [],
        });

        expect(standardRequest).toMatchObject({
            instructions: "Astra instructions.",
            parallel_tool_calls: true,
            tools: [],
        });
        expect(standardRequest.reasoning).not.toHaveProperty("context");
    });

    it("uses Bedrock's standard Responses contract for GPT-6 Astra", () => {
        for (const model of ["openai.gpt-6-astra", "global.openai.gpt-6-astra"]) {
            expect(getCodexModelProperties(model)).toEqual({
                compactionHash: "2911",
                contextWindow: 272_000,
                defaultEffort: "low",
                responsesLite: false,
            });
        }
    });

    it.each([
        ["gpt-6-sol", "low"],
        ["gpt-6-luna", "medium"],
    ] as const)("uses Astra's native Codex contract for %s", (model, defaultEffort) => {
        expect(getCodexModelProperties(model)).toEqual({
            compactionHash: "3000",
            contextWindow: 272_000,
            defaultEffort,
            responsesLite: true,
        });
        expect(resolveCodexReasoningEffort(model, undefined)).toBe(defaultEffort);
        expect(isCodexV2Model(model)).toBe(true);

        for (const bedrockModel of [`openai.${model}`, `global.openai.${model}`]) {
            expect(getCodexModelProperties(bedrockModel)).toEqual({
                compactionHash: "2911",
                contextWindow: 272_000,
                defaultEffort,
                responsesLite: false,
            });
        }
    });

    it.each([
        ["gpt-6.2-astra", 272_000],
        ["gpt-6.2-sol", 500_000],
    ] as const)(
        "uses the published Codex window and the GPT-6.1 Sol contract for %s",
        (model, window) => {
            expect(getCodexModelProperties(model)).toEqual({
                compactionHash: "3000",
                contextWindow: window,
                defaultEffort: "low",
                responsesLite: true,
            });
            expect(resolveCodexReasoningEffort(model, undefined)).toBe("low");
            expect(isCodexV2Model(model)).toBe(true);
            for (const bedrockModel of [
                `openai.${model}`,
                `global.openai.${model}`,
                `us.openai.${model}`,
            ]) {
                expect(getCodexModelProperties(bedrockModel)).toEqual({
                    compactionHash: "2911",
                    contextWindow: window,
                    defaultEffort: "low",
                    responsesLite: false,
                });
            }
        },
    );

    it("uses Codex's own GPT-6.3 Astra contract and Bedrock's 5.5-style routes", () => {
        expect(getCodexModelProperties("gpt-6.3-astra")).toEqual({
            compactionHash: "3000",
            contextWindow: 272_000,
            defaultEffort: "low",
            responsesLite: true,
        });
        expect(resolveCodexReasoningEffort("gpt-6.3-astra", undefined)).toBe("low");
        expect(isCodexV2Model("gpt-6.3-astra")).toBe(true);
        for (const bedrockModel of [
            "openai.gpt-6.3-astra",
            "global.openai.gpt-6.3-astra",
            "us.openai.gpt-6.3-astra",
        ]) {
            expect(getCodexModelProperties(bedrockModel)).toEqual({
                compactionHash: "2911",
                contextWindow: 272_000,
                defaultEffort: "low",
                responsesLite: false,
            });
        }
    });

    it("uses Codex's own GPT-6.1 Sol contract: Responses Lite, hash 3000, low by default", () => {
        expect(getCodexModelProperties("gpt-6.1-sol")).toEqual({
            compactionHash: "3000",
            contextWindow: 272_000,
            defaultEffort: "low",
            responsesLite: true,
        });
        expect(resolveCodexReasoningEffort("gpt-6.1-sol", undefined)).toBe("low");
        expect(isCodexV2Model("gpt-6.1-sol")).toBe(true);
    });
});
