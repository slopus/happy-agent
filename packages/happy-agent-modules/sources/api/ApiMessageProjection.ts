import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type { AgentSpawnPresentation, MessageMode } from "@slopus/happy-agent-client";

import {
    MAX_HISTORY_RECORDED_TOOL_OUTPUT_LENGTH,
    type HistoryBlock,
    type HistoryMessage,
    type HistoryToolPresentation,
} from "../history/index.js";
import { withNormalizedPermissionMode } from "../impl/permissionModes.js";
import { decodeRequestProfile } from "../impl/requestProfile.js";
import { apiValidator } from "./impl/apiValidator.js";
import { toolCallResource, type MessageResourceOptions } from "./ApiToolPresentation.js";

type ReviewedHistoryToolCall = Extract<HistoryBlock, { type: "tool_call" }> & {
    readonly elevated: boolean;
    readonly review: NonNullable<Extract<HistoryBlock, { type: "tool_call" }>["review"]>;
};

const providerTextBlockSchema = Type.Object(
    { type: Type.Literal("text"), text: Type.String() },
    { additionalProperties: true },
);
const providerThinkingBlockSchema = Type.Object(
    { type: Type.Literal("thinking"), thinking: Type.String() },
    { additionalProperties: true },
);
const providerImageBlockSchema = Type.Object(
    {
        type: Type.Literal("image"),
        mediaType: Type.String(),
        data: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
);
const providerToolCallBlockSchema = Type.Object(
    {
        type: Type.Literal("toolCall"),
        id: Type.Optional(Type.String()),
        callId: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        arguments: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: true },
);
const providerRenderedBlockSchema = Type.Union([providerTextBlockSchema, providerImageBlockSchema]);
const providerToolResultBlockSchema = Type.Object(
    {
        type: Type.Literal("tool_result"),
        toolCallId: Type.String(),
        display: Type.Optional(Type.String()),
        rendered: Type.Optional(Type.Array(providerRenderedBlockSchema)),
        isError: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: true },
);
const providerContentSchema = Type.Array(Type.Unknown());

/**
 * Earlier blocks of a streamed assistant message, with each tool call still running settled by
 * its result in `value`, a provider partial's content. A partial carries only the block streaming
 * now and every result so far, so a call made in an earlier block, such as the first of two the
 * model made together, finishes here or not at all.
 */
export function settledToolCalls(
    blocks: readonly Record<string, unknown>[],
    value: unknown,
    reviewedCalls: ReadonlyMap<string, ReviewedHistoryToolCall> = new Map(),
    resultPresentations: ReadonlyMap<
        string,
        HistoryToolPresentation | AgentSpawnPresentation
    > = new Map(),
): Record<string, unknown>[] {
    if (!apiValidator(providerContentSchema).Check(value)) return [...blocks];
    const results = new Map<string, Static<typeof providerToolResultBlockSchema>>();
    for (const candidate of value) {
        const result = checked(providerToolResultBlockSchema, candidate);
        if (result !== undefined) results.set(result.toolCallId, result);
    }
    return blocks.map((block) => {
        const id = block["id"];
        const result = typeof id === "string" ? results.get(id) : undefined;
        if (block["type"] !== "tool_call" || block["status"] !== "running" || result === undefined)
            return block;
        const call = { type: "toolCall", id, name: block["name"], arguments: block["arguments"] };
        const settled = providerMessageContent([call, result], reviewedCalls, resultPresentations);
        return settled?.[0] ?? block;
    });
}

/**
 * Whether a durable message was injected for the model alone and must stay out of the public API.
 *
 * The message remains in durable history — history reads, Auto review evidence, and the model's
 * own context still see it — but no API consumer is shown content the daemon marked internal.
 */
export function messageHiddenFromUser(message: HistoryMessage): boolean {
    return message.hideFromUser === true;
}

export interface MessageProjectionOptions extends MessageResourceOptions {
    /**
     * The mode shown on a user message stored without one, read only when such a message is
     * projected. Earlier daemons accepted messages with none, and the public contract requires
     * every user message to carry a mode.
     */
    readonly defaultMode: () => MessageMode;
}

/** Project one durable history message into the public message shape. */
export function messageResource(
    message: HistoryMessage,
    options: MessageProjectionOptions,
): Record<string, unknown> {
    const role = historyRole(message.role);
    return {
        id: message.recordId,
        role,
        createdAt: message.at ?? 0,
        content: historyBlocks(message.blocks, options),
        ...(role === "service" && message.error !== undefined
            ? { error: structuredClone(message.error) }
            : {}),
        ...(role === "service" && message.failure !== undefined
            ? { failure: structuredClone(message.failure) }
            : {}),
        ...(role === "service" && message.notice !== undefined
            ? { notice: structuredClone(message.notice) }
            : {}),
        metadata: {
            ...(role === "user" && message.userId !== undefined ? { userId: message.userId } : {}),
            ...(message.provider === undefined ? {} : { providerId: message.provider }),
            ...(message.model === undefined ? {} : { modelId: message.model }),
            ...(message.senderAgentId === undefined
                ? {}
                : { senderAgentId: message.senderAgentId }),
            ...(message.senderAgentTextShort === undefined
                ? {}
                : { senderAgentTextShort: message.senderAgentTextShort }),
            ...(message.senderAgentExplanation === undefined
                ? {}
                : { senderAgentExplanation: message.senderAgentExplanation }),
        },
        ...(role === "user" && message.clientMetadata !== undefined
            ? { clientMetadata: message.clientMetadata }
            : {}),
        ...(role === "user" && message.quote !== undefined
            ? { quote: publicQuote(message.quote) }
            : {}),
        ...(role === "user" && message.quickReply !== undefined
            ? { quickReply: structuredClone(message.quickReply) }
            : {}),
        ...(role === "user"
            ? {
                  status: "accepted",
                  delivery: message.delivery ?? "queue",
                  mode: withNormalizedPermissionMode(message.mode ?? options.defaultMode()),
                  profile: decodeRequestProfile(message.profile),
                  runId: message.runId ?? null,
              }
            : {}),
    };
}

/** A quoted story as clients see it: its frame's snapshot stays private. */
function publicQuote({ frame, ...quote }: NonNullable<HistoryMessage["quote"]>) {
    const thumbhash = frame?.thumbhash === undefined ? {} : { thumbhash: frame.thumbhash };
    return { ...quote, frame: frame && { mimeType: frame.mimeType, ...thumbhash } };
}

/** Project the live provider reducer's partial message content into the same public block shape. */
export function providerMessageContent(
    value: unknown,
    reviewedCalls: ReadonlyMap<string, ReviewedHistoryToolCall> = new Map(),
    resultPresentations: ReadonlyMap<
        string,
        HistoryToolPresentation | AgentSpawnPresentation
    > = new Map(),
): readonly Record<string, unknown>[] | undefined {
    if (!apiValidator(providerContentSchema).Check(value)) return undefined;
    const results = new Map<string, Static<typeof providerToolResultBlockSchema>>();
    for (const candidate of value) {
        const result = checked(providerToolResultBlockSchema, candidate);
        if (result !== undefined) results.set(result.toolCallId, result);
    }
    return value.flatMap((candidate): Record<string, unknown>[] => {
        const text = checked(providerTextBlockSchema, candidate);
        if (text !== undefined) return [{ type: "text", text: text.text }];
        const thinking = checked(providerThinkingBlockSchema, candidate);
        if (thinking !== undefined) {
            return [{ type: "reasoning", text: thinking.thinking }];
        }
        const image = checked(providerImageBlockSchema, candidate);
        if (image !== undefined) {
            return [
                {
                    type: "image",
                    mimeType: image.mediaType,
                    data: image.data ?? "",
                },
            ];
        }
        const call = checked(providerToolCallBlockSchema, candidate);
        if (call === undefined) return [];
        const callId = call.id ?? call.callId ?? "unknown";
        const result = results.get(callId);
        const reviewed = reviewedCalls.get(callId);
        const presentation = resultPresentations.get(callId);
        return [
            toolCallResource(
                {
                    id: callId,
                    name: call.name ?? "tool",
                    status:
                        result === undefined
                            ? "running"
                            : result.isError === true
                              ? "failed"
                              : "completed",
                    arguments: call.arguments ?? {},
                    ...(result === undefined ? {} : { output: providerToolOutput(result) }),
                    ...(presentation === undefined ? {} : { presentation }),
                    ...(reviewed === undefined
                        ? {}
                        : { elevated: reviewed.elevated, review: reviewed.review }),
                },
                {},
            ),
        ];
    });
}

function historyBlocks(
    blocks: readonly HistoryBlock[],
    options: MessageResourceOptions,
): readonly Record<string, unknown>[] {
    const results = new Map<string, Extract<HistoryBlock, { type: "tool_result" }>>();
    for (const block of blocks) {
        if (block.type === "tool_result") results.set(block.callId, block);
    }
    return blocks
        .filter((block) => block.type !== "tool_result")
        .map((block): Record<string, unknown> => {
            if (block.type === "configuration") return structuredClone(block);
            if (block.type === "tool_call_request") return structuredClone(block);
            if (block.type === "file") return structuredClone(block);
            if (block.type === "ui" || block.type === "action" || block.type === "quick_replies") {
                return structuredClone(block);
            }
            if (block.type === "text") return { type: "text", text: block.text };
            if (block.type === "thinking") {
                return { type: "reasoning", text: block.thinking };
            }
            if (block.type === "image") {
                return {
                    type: "image",
                    mimeType: block.mediaType,
                    data: block.data ?? "",
                };
            }
            if (block.type === "compaction") {
                return {
                    type: "compaction",
                    trigger: block.trigger,
                    status: block.status,
                    tokensBefore: block.tokensBefore,
                    tokensAfter: block.tokensAfter,
                    failureReason: block.failureReason,
                    startedAt: block.startedAt,
                    completedAt: block.completedAt,
                };
            }
            const result = results.get(block.callId);
            const presentation = block.spawnPresentation ?? served(result?.presentation);
            return toolCallResource(
                {
                    id: block.callId,
                    name: block.name,
                    status:
                        result === undefined
                            ? "running"
                            : result.isError === true
                              ? "failed"
                              : "completed",
                    arguments: block.arguments,
                    ...(result === undefined ? {} : { output: result.output ?? "" }),
                    ...(presentation === undefined ? {} : { presentation }),
                    ...(block.elevated === undefined || block.review === undefined
                        ? {}
                        : { elevated: block.elevated, review: block.review }),
                },
                options,
            );
        });
}

/** Review annotations from a durable message, keyed by Agent Base's stable call identity. */
export function reviewedToolCalls(
    message: HistoryMessage | undefined,
): ReadonlyMap<string, ReviewedHistoryToolCall> {
    const reviewed = new Map<string, ReviewedHistoryToolCall>();
    for (const block of message?.blocks ?? []) {
        if (
            block.type === "tool_call" &&
            block.elevated !== undefined &&
            block.review !== undefined
        ) {
            reviewed.set(block.callId, block as ReviewedHistoryToolCall);
        }
    }
    return reviewed;
}

/** Durable call- and result-owned presentations, by Base call identity. */
export function toolResultPresentations(
    message: HistoryMessage | undefined,
): ReadonlyMap<string, HistoryToolPresentation | AgentSpawnPresentation> {
    const presentations = new Map<string, HistoryToolPresentation | AgentSpawnPresentation>();
    for (const block of message?.blocks ?? []) {
        if (block.type === "tool_call" && block.spawnPresentation !== undefined) {
            presentations.set(block.callId, block.spawnPresentation);
        }
        const presentation = block.type === "tool_result" ? served(block.presentation) : undefined;
        if (block.type === "tool_result" && presentation !== undefined) {
            presentations.set(block.callId, presentation);
        }
    }
    return presentations;
}

/** Withdrawn artifact types are no longer part of the API; their calls show as plain tools. */
function served(
    presentation: HistoryToolPresentation | undefined,
): HistoryToolPresentation | undefined {
    if (
        presentation?.type === "artifact" &&
        (presentation.artifactType === "sidebar_proposal" || presentation.artifactType === "story")
    ) {
        return undefined;
    }
    return presentation;
}

function providerToolOutput(result: Static<typeof providerToolResultBlockSchema>): string {
    if (result.rendered === undefined) return result.display ?? "";
    const output = result.rendered
        .map((block) => (block.type === "text" ? block.text : `[${block.mediaType} image output]`))
        .join("\n");
    if (output.length <= MAX_HISTORY_RECORDED_TOOL_OUTPUT_LENGTH) return output;
    const suffix = `\n...[truncated ${String(
        Math.max(0, output.length - MAX_HISTORY_RECORDED_TOOL_OUTPUT_LENGTH),
    )} chars]`;
    const retained = Math.max(0, MAX_HISTORY_RECORDED_TOOL_OUTPUT_LENGTH - suffix.length);
    return `${output.slice(0, retained)}${suffix}`;
}

function checked<Schema extends TSchema>(
    schema: Schema,
    value: unknown,
): Static<Schema> | undefined {
    return apiValidator(schema).Check(value) ? (value as Static<Schema>) : undefined;
}

function historyRole(role: HistoryMessage["role"]): string {
    if (role === "assistant" || role === "agent") return "agent";
    if (role === "error") return "service";
    return role;
}
