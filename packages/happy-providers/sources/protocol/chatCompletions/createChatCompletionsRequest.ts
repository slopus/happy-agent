import type {
    SessionAssistantBlock,
    SessionContext,
    SessionInputBlock,
    SessionOutputBlock,
    SessionToolCallBlock,
    SessionToolResultBlock,
} from "@/core/SessionContext.js";
import type { SessionTool } from "@/core/SessionTool.js";
import type { SessionRunRequest } from "@/core/SessionRunRequest.js";
import { toSessionAgentNotificationMessage } from "@/core/toSessionAgentNotificationMessage.js";
import { toLlmParametersSchema, toLlmSchema } from "@/tools/sanitizeSchema.js";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { chatToolSearchRound, toChatFunctionCall } from "./chatToolSearch.js";
import { toolName } from "./toolName.js";

const kimiSummarySchema = Type.Object({
    type: Type.Literal("kimi_summary"),
    continuation: Type.String(),
});

export function createChatCompletionsRequest(options: {
    context: SessionContext;
    model: string;
    tools: readonly SessionTool[];
    request: SessionRunRequest;
    generation?: Readonly<Record<string, unknown>>;
    /** Where assistant reasoning is replayed, or null to leave it off the wire. */
    reasoningField?: "reasoning_content" | "reasoning" | null;
    vendor?: string;
    /** Strips regex patterns from tool and structured-output schemas the endpoint rejects. */
    stripSchemaPatterns?: boolean;
}): object {
    // Kimi and GLM replay reasoning_content on every assistant turn, even when it is empty.
    const reasoningField =
        options.reasoningField === undefined ? "reasoning_content" : options.reasoningField;
    const vendor = options.vendor ?? "Bedrock";
    const messages: object[] = [];
    if (options.context.instructions)
        messages.push({ role: "system", content: options.context.instructions });
    for (const original of options.context.messages) {
        const message =
            original.role === "agent" ? toSessionAgentNotificationMessage(original) : original;
        switch (message.role) {
            case "system":
            case "user":
                messages.push({ role: message.role, content: inputContent(message.content) });
                break;
            case "assistant": {
                for (const response of splitResponses(message.content)) {
                    const { blocks, results } = response;
                    const textBlocks = blocks.filter((block) => block.type === "text");
                    const reasoning = blocks
                        .filter((block) => block.type === "reasoning")
                        .map((block) => block.text ?? "")
                        .join("");
                    const calls = blocks.filter((block) => block.type === "tool_call");
                    messages.push({
                        role: "assistant",
                        ...(textBlocks.length === 0 ||
                        (calls.length > 0 && textBlocks.every((block) => !block.text.trim()))
                            ? {}
                            : { content: inputContent(textBlocks) }),
                        ...(reasoningField === null ||
                        (reasoningField !== "reasoning_content" && !reasoning)
                            ? {}
                            : { [reasoningField]: reasoning }),
                        ...(calls.length === 0
                            ? {}
                            : {
                                  tool_calls: calls.map((call) => ({
                                      id: call.callId,
                                      type: "function",
                                      function: toChatFunctionCall(call),
                                  })),
                              }),
                    });
                    for (const result of results) {
                        messages.push({
                            role: "tool",
                            tool_call_id: result.callId,
                            content: inputContent(result.content),
                        });
                    }
                }
                break;
            }
            case "tool":
                messages.push({
                    role: "tool",
                    tool_call_id: message.callId,
                    content: inputContent(message.content),
                });
                break;
            case "compaction":
                if (message.encryptedContent !== null)
                    throw new Error("Chat Completions cannot replay encrypted compaction.");
                if (message.content !== null)
                    messages.push({ role: "user", content: message.content });
                if (Value.Check(kimiSummarySchema, message.vendor))
                    messages.push({ role: "user", content: message.vendor.continuation });
                break;
        }
    }
    const tools = options.tools.map((tool) => {
        if (tool.server !== undefined || tool.grammar !== undefined) {
            throw new Error(`This ${vendor} model supports ordinary function tools only.`);
        }
        return {
            type: "function",
            function: {
                name: toolName(tool),
                ...(tool.description === undefined ? {} : { description: tool.description }),
                parameters:
                    tool.parameters === undefined
                        ? { type: "object", properties: {} }
                        : options.stripSchemaPatterns === true
                          ? toLlmParametersSchema(tool.parameters)
                          : tool.parameters,
            },
        };
    });
    if (new Set(options.tools.map(toolName)).size !== tools.length) {
        throw new Error(
            "Chat Completions tool names must be unique after namespace serialization.",
        );
    }
    return {
        model: options.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(tools.length === 0 ? {} : { tools }),
        ...options.generation,
        ...(options.request.structuredOutput === undefined
            ? {}
            : {
                  response_format: {
                      type: "json_schema",
                      json_schema: {
                          name: options.request.structuredOutput.name,
                          schema:
                              options.stripSchemaPatterns === true
                                  ? toLlmSchema(options.request.structuredOutput.schema)
                                  : options.request.structuredOutput.schema,
                      },
                  },
              }),
    };
}

/**
 * Separates the responses one assistant message holds.
 *
 * A tool search is answered inside the run, so the caller stores the searching response, its
 * results, and the response that followed as one message. The endpoint saw them apart, and a call's
 * result must directly follow the message that made it. A response interrupted before its search
 * was answered keeps no trace of that search.
 */
function splitResponses(
    content: readonly SessionAssistantBlock[],
): { blocks: SessionAssistantBlock[]; results: SessionToolResultBlock[] }[] {
    const answered = new Map<string, SessionToolResultBlock>();
    for (const block of content) {
        if (block.type !== "tool_result") continue;
        if (block.content.length === 0)
            throw new Error("Chat Completions cannot replay another provider's tool results.");
        answered.set(block.callId, block);
    }
    let current: { blocks: SessionAssistantBlock[]; results: SessionToolResultBlock[] } = {
        blocks: [],
        results: [],
    };
    const responses = [current];
    let round: string | undefined;
    let answeredCurrent = false;
    let dropped = false;
    for (const block of content) {
        if (block.type === "tool_result") {
            answeredCurrent = true;
            continue;
        }
        const owned = block.type === "tool_call" && block.server === true;
        const result = owned ? answered.get(block.callId) : undefined;
        if (owned && result === undefined) {
            dropped = true;
            continue;
        }
        const nextRound = owned ? chatToolSearchRound(block as SessionToolCallBlock) : undefined;
        // Storage may pair each search with its result, so searches of one response can follow
        // a result; anything else after a result was written by a later response.
        if (answeredCurrent && (!owned || nextRound !== round)) {
            current = { blocks: [], results: [] };
            responses.push(current);
            answeredCurrent = false;
        }
        if (owned) round = nextRound;
        current.blocks.push(block);
        if (result !== undefined) current.results.push(result);
    }
    return dropped ? responses.filter((response) => response.blocks.length > 0) : responses;
}

function inputContent(
    blocks: readonly (SessionInputBlock | SessionOutputBlock)[],
): string | object[] {
    if (blocks.length === 1 && blocks[0]?.type === "text") return blocks[0].text;
    return blocks.map((block) => {
        if (block.type === "tool_call_request")
            throw new Error("Tool requests must be consumed before inference.");
        return block.type === "text"
            ? { type: "text", text: block.text }
            : {
                  type: "image_url",
                  image_url: { url: `data:${block.mimeType};base64,${block.data}` },
              };
    });
}
