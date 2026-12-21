import type { AnthropicBedrockTransport } from "@/vendors/bedrock/AnthropicBedrockTransport.js";

export function resolveAnthropicBedrockModelId(
    model: string,
    region: string,
    transport: AnthropicBedrockTransport = "runtime",
): string {
    if (!model.startsWith("anthropic/")) return model;
    const modelName = model.slice("anthropic/".length);
    const base = `anthropic.claude-${modelName}`;
    if (
        ![
            "fable-5-2",
            "fable-5-1",
            "fable-5",
            "opus-5-6",
            "sonnet-5-6",
            "opus-5-5",
            "opus-5",
            "opus-4-8",
            "sonnet-5-5",
            "sonnet-5",
        ].includes(modelName)
    ) {
        throw new Error(
            `Anthropic model "${model}" is not available through Rig's Bedrock catalog. Pass a Bedrock model or inference-profile ID directly to use an unlisted model.`,
        );
    }
    if (transport === "mantle") return base;
    if (modelName === "sonnet-5-6") {
        if (region === "ap-south-1" || region === "ap-south-2") return `in.${base}`;
        return region.startsWith("us-") ? `us.${base}` : `global.${base}`;
    }
    // AWS offers these models through only the US geo profile and the global one.
    if (modelName === "opus-5-6" || modelName === "fable-5-2" || modelName === "fable-5-1") {
        return region.startsWith("us-") ? `us.${base}` : `global.${base}`;
    }
    // AWS documents only the global profile for Sonnet 5.5; it has no geo profiles.
    if (modelName === "sonnet-5-5") return `global.${base}`;
    // AWS offers Opus 5.5 through the same five geo profiles as Opus 5: us, eu, jp, au, global.
    if (modelName === "opus-5-5" || modelName === "opus-5" || modelName === "opus-4-8") {
        if (region === "ap-northeast-1" || region === "ap-northeast-3") {
            return `jp.${base}`;
        }
        if (region === "ap-southeast-2") return `au.${base}`;
        if (region.startsWith("eu-")) return `eu.${base}`;
        if (region.startsWith("us-")) return `us.${base}`;
        return `global.${base}`;
    }
    if (modelName === "fable-5") {
        if (region.startsWith("eu-")) return `eu.${base}`;
        if (region.startsWith("us-")) return `us.${base}`;
        return `global.${base}`;
    }
    if (modelName === "sonnet-5") {
        if (region === "ap-southeast-2" || region === "ap-southeast-4") {
            return `au.${base}`;
        }
        if (region.startsWith("eu-")) return `eu.${base}`;
        if (region.startsWith("us-")) return `us.${base}`;
        return `global.${base}`;
    }
    return base;
}
