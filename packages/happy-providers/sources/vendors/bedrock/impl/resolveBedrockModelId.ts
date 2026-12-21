const BEDROCK_MODEL_IDS: Readonly<Record<string, string>> = {
    "anthropic/fable-5-2": "anthropic.claude-fable-5-2",
    "anthropic/fable-5-1": "anthropic.claude-fable-5-1",
    "anthropic/fable-5": "anthropic.claude-fable-5",
    "anthropic/opus-5-6": "anthropic.claude-opus-5-6",
    "anthropic/sonnet-5-6": "anthropic.claude-sonnet-5-6",
    "anthropic/opus-5-5": "anthropic.claude-opus-5-5",
    "anthropic/opus-5": "anthropic.claude-opus-5",
    "anthropic/opus-4-8": "anthropic.claude-opus-4-8",
    "anthropic/sonnet-5-5": "anthropic.claude-sonnet-5-5",
    "anthropic/sonnet-5": "anthropic.claude-sonnet-5",
    "openai/gpt-5.4": "openai.gpt-5.4",
    "openai/gpt-6.3-astra": "openai.gpt-6.3-astra",
    "openai/gpt-6.2-astra": "openai.gpt-6.2-astra",
    "openai/gpt-6.2-sol": "openai.gpt-6.2-sol",
    "openai/gpt-6-astra": "openai.gpt-6-astra",
    "openai/gpt-6-sol": "openai.gpt-6-sol",
    "openai/gpt-6-luna": "openai.gpt-6-luna",
    "openai/gpt-5.6-luna": "openai.gpt-5.6-luna",
    "openai/gpt-5.6-sol": "openai.gpt-5.6-sol",
    "openai/gpt-5.6-terra": "openai.gpt-5.6-terra",
};

export function resolveBedrockModelId(modelId: string): string {
    return BEDROCK_MODEL_IDS[modelId] ?? modelId;
}
