import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import type { SessionToolCallBlock } from "@/core/SessionContext.js";
import type { SessionTool } from "@/core/SessionTool.js";
import { toLlmParametersSchema } from "@/tools/sanitizeSchema.js";
import { toolName } from "./toolName.js";

/** Ranks deferred tools against a query, best first. */
export type ChatToolRanker = (
    tools: readonly SessionTool[],
    query: string,
    limit: number,
) => readonly SessionTool[];

/**
 * Tool search over a protocol that has none.
 *
 * The request's tool list precedes the conversation in the endpoint's prompt cache, so found tools
 * are never added to it. The search result carries their definitions as text instead, and the model
 * calls them through one fixed function that this protocol unwraps before the caller sees the call.
 */
export interface ChatToolSearch {
    /** The tools the endpoint is given: the eager ones, the search, and the call function. */
    readonly wireTools: readonly SessionTool[];
    readonly search: SessionTool;
    readonly call: SessionTool;
    readonly deferred: readonly SessionTool[];
    /** Every tool the caller executes, by wire name. */
    readonly callable: ReadonlyMap<string, SessionTool>;
}

const DEFAULT_RESULTS = 5;

const searchArgumentsSchema = Type.Object({
    query: Type.String({ minLength: 1, pattern: "\\S" }),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
});
const callArgumentsSchema = Type.Object({
    name: Type.String({ minLength: 1 }),
    arguments: Type.Optional(Type.Unknown()),
});
const objectSchema = Type.Record(Type.String(), Type.Unknown());
const vendorSchema = Type.Object({
    provider: Type.Literal("chat_completions"),
    /** The function the model called to reach this tool, when it was not the tool itself. */
    via: Type.Optional(Type.String()),
    /** Which response of the run a search belongs to: the ID of its first search. */
    round: Type.Optional(Type.String()),
});

/** Reads the caller's search descriptors, or undefined when it supplied none. */
export function readChatToolSearch(tools: readonly SessionTool[]): ChatToolSearch | undefined {
    const search = tools.find((tool) => isClientDescriptor(tool, "tool_search"));
    const call = tools.find((tool) => isClientDescriptor(tool, "call_tool"));
    if (search === undefined || call === undefined) return undefined;
    const deferred = tools.filter((tool) => tool.server === undefined && tool.defer === true);
    const eager = tools.filter(
        (tool) => tool !== search && tool !== call && !deferred.includes(tool),
    );
    const withoutDescriptor = ({ server: _server, ...tool }: SessionTool): SessionTool => tool;
    return {
        wireTools:
            deferred.length === 0
                ? eager
                : [
                      ...eager,
                      {
                          ...withoutDescriptor(search),
                          description:
                              `${search.description ?? ""}\n\nTools that can be found: ${deferred
                                  .map(toolName)
                                  .join(", ")}`.trim(),
                      },
                      withoutDescriptor(call),
                  ],
        search,
        call,
        deferred,
        callable: new Map(
            tools
                .filter((tool) => tool.server === undefined)
                .map((tool) => [toolName(tool), tool] as const),
        ),
    };
}

/** The tool a call function's arguments name, with the arguments meant for it. */
export function unwrapChatToolCall(
    toolSearch: ChatToolSearch,
    encoded: string,
): { tool: SessionTool; arguments: string } | undefined {
    const parsed = parseJson(encoded);
    if (!Value.Check(callArgumentsSchema, parsed)) return undefined;
    const tool = toolSearch.callable.get(parsed.name);
    if (tool === undefined) return undefined;
    // Some models encode the inner arguments a second time.
    const inner =
        typeof parsed.arguments === "string"
            ? parseJson(parsed.arguments)
            : (parsed.arguments ?? {});
    return Value.Check(objectSchema, inner)
        ? { tool, arguments: JSON.stringify(inner) }
        : undefined;
}

/** Answers a call this protocol owns: a search, or a call function that named no usable tool. */
export function answerChatToolSearch(
    toolSearch: ChatToolSearch,
    call: SessionToolCallBlock,
    rank: ChatToolRanker,
    options: { stripSchemaPatterns?: boolean } = {},
): { text: string; isError?: true } {
    const parsed = parseJson(call.arguments);
    const callName = toolName(toolSearch.call);
    if (call.name === toolSearch.call.name) {
        if (!Value.Check(callArgumentsSchema, parsed))
            return {
                text: `${callName} needs the tool's name in "name" and its arguments in "arguments".`,
                isError: true,
            };
        return {
            text: toolSearch.callable.has(parsed.name)
                ? `The "arguments" for "${parsed.name}" must be a JSON object.`
                : `No tool is named "${parsed.name}". Use ${toolName(toolSearch.search)} to find the right name.`,
            isError: true,
        };
    }
    if (!Value.Check(searchArgumentsSchema, parsed))
        return {
            text: `${toolName(toolSearch.search)} needs search words in "query".`,
            isError: true,
        };
    const found = rank(toolSearch.deferred, parsed.query, parsed.limit ?? DEFAULT_RESULTS);
    if (found.length === 0)
        return { text: "No tool matched. Search again with other words or an exact tool name." };
    return {
        text: [
            `Call any of these with ${callName}, giving its name and arguments that fit its parameters.`,
            ...found.map((tool) =>
                JSON.stringify({
                    name: toolName(tool),
                    ...(tool.description === undefined ? {} : { description: tool.description }),
                    parameters:
                        tool.parameters === undefined
                            ? { type: "object", properties: {} }
                            : options.stripSchemaPatterns === true
                              ? toLlmParametersSchema(tool.parameters)
                              : tool.parameters,
                }),
            ),
        ].join("\n"),
    };
}

/** Replay metadata for a call the model made through the call function. */
export function chatToolCallVendor(call: SessionTool): object {
    return { provider: "chat_completions", via: toolName(call) };
}

/** Replay metadata for a call this protocol answers. */
export function chatToolSearchVendor(round: string): object {
    return { provider: "chat_completions", round };
}

/** The function call exactly as the model made it, which is what the endpoint has cached. */
export function toChatFunctionCall(call: SessionToolCallBlock): {
    name: string;
    arguments: string;
} {
    const via = Value.Check(vendorSchema, call.vendor) ? call.vendor.via : undefined;
    if (via === undefined) return { name: toolName(call), arguments: call.arguments };
    return {
        name: via,
        arguments: JSON.stringify({ name: toolName(call), arguments: parseJson(call.arguments) }),
    };
}

/** The response a search was part of, when its metadata is still attached. */
export function chatToolSearchRound(call: SessionToolCallBlock): string | undefined {
    return Value.Check(vendorSchema, call.vendor) ? call.vendor.round : undefined;
}

function isClientDescriptor(tool: SessionTool, type: string): boolean {
    return tool.server?.type === type && tool.server.execution === "client";
}

function parseJson(encoded: string): unknown {
    try {
        return JSON.parse(encoded);
    } catch {
        return undefined;
    }
}
