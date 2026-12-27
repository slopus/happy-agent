import {
    defineAgentTool,
    type AgentModule,
    type AgentModuleHooks,
    type AgentModuleScope,
    type AnyAgentTool,
} from "@slopus/happy-agent-base";
import type {
    AnthropicBedrockTransport,
    ProviderModelCompatibilityType,
} from "@slopus/happy-providers";
import { Type } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";
import type { ConfigModule } from "../config/index.js";

const exact = { additionalProperties: false } as const;
const emptyResultSchema = Type.Object({}, exact);
const codexSearchParameters = Type.Object(
    {
        limit: Type.Optional(
            Type.Integer({
                description: "Maximum number of matching tools to return. Defaults to 8.",
                minimum: 1,
            }),
        ),
        query: Type.String({
            description: "Search terms describing the tool or capability needed next.",
            minLength: 1,
        }),
    },
    exact,
);

const CODEX_TOOL_SEARCH_DESCRIPTION =
    "Search the deferred Happy Agent tool catalog with BM25 and make the best matching tools callable. Use this when the capability summary says an appropriate tool exists but its definition is not currently loaded.";

const CLAUDE_TOOL_SEARCH_MODELS = [
    "anthropic/fable-5-2",
    "anthropic/opus-5-6",
    "anthropic/sonnet-5-6",
    "anthropic/haiku-5-5",
    "anthropic/opus-5-5",
    "anthropic/opus-5",
    "anthropic/sonnet-5-5",
    "anthropic/sonnet-5",
    "anthropic/fable-5-1",
    "anthropic/fable-5",
    "anthropic/opus-4-8",
] as const;

const CODEX_TOOL_SEARCH_MODELS = [
    // OpenAI's model pages list tool_search among both models' Responses tools.
    "openai/gpt-6.2-sol",
    // supports_search_tool=true in openai/codex@219674a394 models-manager/models.json.
    "openai/gpt-6.3-astra",
    "openai/gpt-6.2-astra",
    "openai/gpt-6.1-sol",
    // supports_search_tool=true in openai/codex@126a0ee92e models-manager/models.json.
    "openai/gpt-6.1-terra",
    "openai/gpt-6-astra",
    "openai/gpt-6-sol",
    "openai/gpt-6-luna",
    "openai/gpt-5.6-sol",
    "openai/gpt-5.6-terra",
    "openai/gpt-5.6-luna",
] as const;

const chatSearchParameters = Type.Object(
    {
        limit: Type.Optional(
            Type.Integer({
                description: "Maximum number of tools to return. Defaults to 5.",
                minimum: 1,
            }),
        ),
        query: Type.String({
            description: "An exact tool name, or words describing what you need to do.",
            minLength: 1,
        }),
    },
    exact,
);
const chatCallParameters = Type.Object(
    {
        name: Type.String({ description: "The tool's exact name.", minLength: 1 }),
        arguments: Type.Object(
            {},
            {
                additionalProperties: true,
                description: "The tool's arguments, matching the parameters tool_search returned.",
            },
        ),
    },
    exact,
);

/** The provider/model identity that selects one exact native discovery surface. */
export interface ToolDiscoverySelection {
    readonly providerKind: ProviderModelCompatibilityType | undefined;
    readonly model: string | undefined;
    readonly bedrockTransport?: AnthropicBedrockTransport;
}

const claudeToolSearch = defineAgentTool({
    name: "ToolSearch",
    server: { type: "ToolSearch" },
    persistInHistory: false,
    visibleToUser: false,
    returnType: emptyResultSchema,
    shouldReviewInAutoMode: () => false,
    autoReview: "never",
    execute: () => Promise.reject(new Error("Claude owns ToolSearch execution.")),
    toLLM: () => [],
});

const bedrockToolSearch = defineAgentTool({
    name: "ToolSearch",
    server: {
        type: "tool_search_tool_regex",
        name: "tool_search_tool_regex",
    },
    persistInHistory: false,
    visibleToUser: false,
    returnType: emptyResultSchema,
    shouldReviewInAutoMode: () => false,
    autoReview: "never",
    execute: () => Promise.reject(new Error("Anthropic Bedrock owns ToolSearch execution.")),
    toLLM: () => [],
});

const codexToolSearch = defineAgentTool({
    name: "tool_search",
    description: CODEX_TOOL_SEARCH_DESCRIPTION,
    parameters: codexSearchParameters,
    server: {
        type: "tool_search",
        execution: "client",
        description: CODEX_TOOL_SEARCH_DESCRIPTION,
        parameters: codexSearchParameters,
    },
    persistInHistory: false,
    visibleToUser: false,
    returnType: emptyResultSchema,
    shouldReviewInAutoMode: () => false,
    autoReview: "never",
    execute: () => Promise.reject(new Error("Codex owns tool_search execution.")),
    toLLM: () => [],
});

const chatToolSearch = defineAgentTool({
    name: "tool_search",
    description:
        "Find tools that are available but not listed among your functions, and get their descriptions and parameters. Search before concluding that you cannot do something, then use what you found with call_tool.",
    parameters: chatSearchParameters,
    server: { type: "tool_search", execution: "client" },
    persistInHistory: false,
    visibleToUser: false,
    returnType: emptyResultSchema,
    shouldReviewInAutoMode: () => false,
    autoReview: "never",
    execute: () => Promise.reject(new Error("The provider owns tool_search execution.")),
    toLLM: () => [],
});

/** Its calls reach Happy as calls of the tool they name, so that tool's own review applies. */
const chatCallTool = defineAgentTool({
    name: "call_tool",
    description:
        "Call a tool that tool_search returned. Search for a tool first unless its parameters are already in this conversation. Functions you were given directly are called directly, not through this.",
    parameters: chatCallParameters,
    server: { type: "call_tool", execution: "client" },
    persistInHistory: false,
    visibleToUser: false,
    returnType: emptyResultSchema,
    shouldReviewInAutoMode: () => false,
    autoReview: "never",
    execute: () => Promise.reject(new Error("The provider owns call_tool execution.")),
    toLLM: () => [],
});

/**
 * Select the discovery tools this exact provider/model route supports.
 *
 * An OpenAI-compatible endpoint needs only function calling, because the provider runs the search,
 * so every model it serves gets them. The other lists are deliberately closed. A new or unproven route gets no search descriptor, which
 * makes Providers expose every `defer`-marked client tool eagerly instead of hiding usable tools.
 */
export function toolDiscoveryTools(selection: ToolDiscoverySelection): readonly AnyAgentTool[] {
    if (
        selection.providerKind === "claude" &&
        includes(CLAUDE_TOOL_SEARCH_MODELS, selection.model)
    ) {
        return [claudeToolSearch];
    }
    if (
        selection.providerKind === "bedrock" &&
        selection.bedrockTransport === "runtime" &&
        includes(CLAUDE_TOOL_SEARCH_MODELS, selection.model)
    ) {
        return [bedrockToolSearch];
    }
    if (selection.providerKind === "codex" && includes(CODEX_TOOL_SEARCH_MODELS, selection.model)) {
        return [codexToolSearch];
    }
    if (selection.providerKind === "openai_compatible") return [chatToolSearch, chatCallTool];
    return [];
}

/** Native tool discovery for the normal Happy Agent tool catalog. */
export class ToolDiscoveryModule implements AgentModule {
    readonly name = "toolDiscovery";

    constructor(private readonly config: ConfigModule) {}

    readonly #hooks: AgentModuleHooks = {
        tools: (_ctx: Context, scope: AgentModuleScope): readonly AnyAgentTool[] => {
            const bedrockTransport = this.config.anthropicBedrockTransport(
                scope.agent.provider,
                scope.agent.model,
            );
            return toolDiscoveryTools({
                providerKind: scope.agent.providerKind,
                model: scope.agent.model,
                ...(bedrockTransport === undefined ? {} : { bedrockTransport }),
            });
        },
    };

    readonly beforeStart = (): AgentModuleHooks => this.#hooks;
}

function includes(values: readonly string[], value: string | undefined): boolean {
    return value !== undefined && values.includes(value);
}
