/** The shortest time between two whole copies of a message whose text is still streaming. */
export const MESSAGE_PARTIAL_INTERVAL_MS = 5_000;

/** One agent's streamed assistant message, which the API accumulates block by block. */
export interface StreamingAssistantMessage {
    /** Blocks of earlier provider segments of this message. */
    committed: Record<string, unknown>[];
    /** Blocks of the segment streaming now. */
    current: Record<string, unknown>[];
    messageId: string;
    runId: string;
    createdAt: number;
    /** When the last whole copy of it went out: its creation, an update, or a partial. */
    announcedAt: number;
    /** The `seq` of the last `message.delta` sent for it; `0` before the first. */
    seq: number;
}

/**
 * The content of the `message.partial` due after a delta at `occurredAt`, or nothing.
 *
 * A partial is due once 5 seconds have passed since the message's last whole copy, so a quiet
 * stream sends none. None goes out while the blocks held here disagree with the offsets the deltas
 * announced: a partial is what a client that missed a delta trusts, and it must not contradict
 * the deltas that follow it.
 */
export function streamingMessagePartial(
    message: StreamingAssistantMessage,
    offsets: readonly number[],
    occurredAt: number,
): Record<string, unknown>[] | undefined {
    if (occurredAt - message.announcedAt < MESSAGE_PARTIAL_INTERVAL_MS) return undefined;
    const content = [...message.committed, ...message.current];
    for (let index = 0; index < Math.max(content.length, offsets.length); index += 1) {
        if (streamedTextLength(content[index]) !== (offsets[index] ?? 0)) return undefined;
    }
    return content;
}

function streamedTextLength(block: Record<string, unknown> | undefined): number {
    if (block?.["type"] !== "text" && block?.["type"] !== "reasoning") return 0;
    const text = block["text"];
    return typeof text === "string" ? text.length : 0;
}
