import { describe, expect, it } from "vitest";
import { createCodexCliRequest } from "@/vendors/codex/impl/createCodexCliRequest.js";
import { codexCliAgent } from "@/vendors/foreignAgents/codexCliAgent.js";

const request = {
    clientMetadata: {},
    context: { instructions: "Test", messages: [] },
    effort: "persistent",
    model: "gpt-6.3-astra",
    promptCacheKey: "test",
    tools: [],
} as const;

describe("Codex persistent effort", () => {
    it.each([true, false])(
        "sends disabled on the wire with parallelToolCalls=%s",
        (parallelToolCalls) => {
            const payload = createCodexCliRequest({ ...request, parallelToolCalls });
            expect(payload.reasoning).toEqual(
                parallelToolCalls
                    ? { effort: "disabled" }
                    : { effort: "disabled", context: "all_turns" },
            );
            expect(payload.include).toContain("reasoning.encrypted_content");
            expect(
                createCodexCliRequest({ ...request, parallelToolCalls, effort: "high" }).reasoning
                    ?.effort,
            ).toBe("high");
        },
    );
    it.each(["openai.gpt-6.3-astra", "global.openai.gpt-6.3-astra", "gpt-6.2-astra"])(
        "rejects unsupported route %s",
        (model) => {
            expect(() => createCodexCliRequest({ ...request, model })).toThrow(
                "requires native Codex",
            );
        },
    );
    it("passes the named mode to Codex CLI only on Astra and honors the CLI's reported options", () => {
        const id = "codex-cli/gpt-6.3-astra";
        expect(
            codexCliAgent.models
                .filter((model) => model.effortLevels.includes("persistent"))
                .map((model) => model.id),
        ).toEqual([id]);
        expect(codexCliAgent.profile.modelOptions?.(id, "persistent")).toContainEqual({
            configId: "reasoning_effort",
            value: "persistent",
        });
        const astra = { value: request.model, name: "Astra" };
        const models = codexCliAgent.modelsFromSelector([
            { ...astra, meta: { efforts: ["high", "persistent"] } },
            { ...astra, meta: { efforts: ["high"] } },
        ]);
        expect(models.map((model) => model.effortLevels)).toEqual([
            ["high", "persistent"],
            ["high"],
        ]);
    });
});
