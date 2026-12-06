import type { AgentMessageMetadata } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * The provenance marker that decides whether a user-role message may ever be trusted as human
 * authorization by the automatic permission reviewer.
 *
 * The reviewer's entire trust model rests on one distinction: a message the human actually typed
 * versus a message an agent, a tool, or the environment produced that merely wears the user role.
 * Provider input shapes only have "user" and "assistant" roles, so goal continuations, collaboration
 * hand-offs, and surfaced shell commands all arrive as `role: "user"`. If trust were inferred from
 * the *absence* of a marker, any of those synthetic messages — including one an agent writes for
 * itself, such as its own goal objective — would be read as the user authorizing an action. That is
 * a forgery path, so trust must require an explicit, positive statement of human origin and never be
 * inferred from missing metadata.
 *
 * The rule is therefore: a host stamps a genuine end-user submission with `messageOrigin: "user"`;
 * everything the system generates on the agent's behalf stamps `messageOrigin: "agent"` (or leaves
 * the field off, which is treated the same way). Only `"user"` is trusted; anything else, including
 * an unstamped message, is untrusted context. This fails closed: a human path that forgets the
 * marker under-authorizes rather than an agent path over-authorizing.
 *
 * A third origin, `"guest"`, marks what an outside person wrote to an exported bot. It is a real
 * person's message, so history shows it as theirs, but it is not the user's: it authorizes nothing,
 * and every check that asks for `"user"` treats it as untrusted.
 */

/** The metadata key carrying a message's provenance for the automatic permission reviewer. */
export const MESSAGE_ORIGIN_METADATA_KEY = "messageOrigin";

/** Stamp a message the end user actually submitted; only this provenance may be trusted evidence. */
export const USER_MESSAGE_ORIGIN_METADATA = Object.freeze({
    [MESSAGE_ORIGIN_METADATA_KEY]: "user",
} as const);

/** Stamp a message the system generated on the agent's behalf; never trusted user authorization. */
export const AGENT_MESSAGE_ORIGIN_METADATA = Object.freeze({
    [MESSAGE_ORIGIN_METADATA_KEY]: "agent",
} as const);

/**
 * Stamp a message an exported bot's guest wrote. A guest is a real person but not the user, so
 * this is attribution, never authorization.
 */
export const GUEST_MESSAGE_ORIGIN_METADATA = Object.freeze({
    [MESSAGE_ORIGIN_METADATA_KEY]: "guest",
} as const);

/** Whether this message's metadata positively marks it as written by an exported bot's guest. */
export function isGuestOriginMetadata(metadata: AgentMessageMetadata | undefined): boolean {
    return ownMetadataValue(metadata, MESSAGE_ORIGIN_METADATA_KEY) === "guest";
}

/**
 * Whether this message's metadata positively marks it as an end-user submission. A missing marker,
 * an `"agent"` marker, or any other value is not human origin.
 */
export function isUserOriginMetadata(metadata: AgentMessageMetadata | undefined): boolean {
    return ownMetadataValue(metadata, MESSAGE_ORIGIN_METADATA_KEY) === "user";
}

/**
 * One metadata field, read only when the metadata itself carries it.
 *
 * A value reached through the prototype chain was never stamped on this message, and treating one
 * as a stamp would let a shared or polluted prototype authorize every message that omits the
 * marker — the exact forgery this module exists to prevent.
 */
function ownMetadataValue(metadata: AgentMessageMetadata | undefined, key: string): unknown {
    if (metadata === undefined || metadata === null || typeof metadata !== "object") {
        return undefined;
    }
    return Object.hasOwn(metadata, key) ? (metadata as Record<string, unknown>)[key] : undefined;
}

/**
 * The metadata key naming the specific agent that sent a system-generated message: a goal
 * continuation names the agent driving itself, a collaboration delivery names the sending
 * collaborator. This is attribution, never authorization — a sender ID grants nothing, and the
 * permission reviewer must not read it as trust.
 */
export const SENDER_AGENT_ID_METADATA_KEY = "senderAgentId";

const senderAgentIdSchema = Type.String({
    minLength: 1,
    maxLength: 256,
    pattern: "^[^\\u0000\\r\\n]+$",
});

/** Stamp the specific sending agent on a system-generated message's metadata. */
export function senderAgentIdMetadata(agentId: string): {
    readonly [SENDER_AGENT_ID_METADATA_KEY]: string;
} {
    if (!Value.Check(senderAgentIdSchema, agentId)) {
        throw new Error("The sender agent ID is not a valid metadata value.");
    }
    return Object.freeze({ [SENDER_AGENT_ID_METADATA_KEY]: agentId });
}

/**
 * The specific sending agent this message's metadata names, or undefined when it names none or
 * carries something that is not a plausible agent identity.
 */
export function senderAgentIdOf(metadata: AgentMessageMetadata | undefined): string | undefined {
    const value = ownMetadataValue(metadata, SENDER_AGENT_ID_METADATA_KEY);
    return Value.Check(senderAgentIdSchema, value) ? value : undefined;
}

/**
 * @deprecated Read {@link SENDER_AGENT_TEXT_SHORT_METADATA_KEY} when a message carries it; this one
 * line stays for clients that do not, cut from the short text's first line.
 *
 * The metadata key carrying the sending agent's one-line account of why it sent a message, so a
 * person reading the recipient's conversation sees what the message is before opening it. Like
 * the sender ID it is attribution only and authorizes nothing.
 */
export const SENDER_AGENT_EXPLANATION_METADATA_KEY = "senderAgentExplanation";

/** The longest explanation an agent may give for one message. */
export const MAX_SENDER_AGENT_EXPLANATION_LENGTH = 120;

/** One line, short enough to sit beside the sender's name. */
export function senderAgentExplanationSchemaOf(description?: string) {
    return Type.String({
        minLength: 1,
        maxLength: MAX_SENDER_AGENT_EXPLANATION_LENGTH,
        pattern: "^[^\\u0000\\r\\n]+$",
        ...(description === undefined ? {} : { description }),
    });
}

const senderAgentExplanationSchema = senderAgentExplanationSchemaOf();

/**
 * The `explanation` argument every agent-messaging tool requires, with one wording for every
 * model, so each tool's message rows read the same way.
 */
export const senderAgentExplanationArgumentSchema = senderAgentExplanationSchemaOf(
    '2–8 words saying what this message says, shown to the user; refer to agents by their ID. Example: "Why the CSV tests fail" or "Asking for the deploy logs".',
);

/** Stamp the sending agent's explanation on a system-generated message's metadata. */
export function senderAgentExplanationMetadata(explanation: string): {
    readonly [SENDER_AGENT_EXPLANATION_METADATA_KEY]: string;
} {
    if (!Value.Check(senderAgentExplanationSchema, explanation)) {
        throw new Error("The sender agent explanation is not a valid metadata value.");
    }
    return Object.freeze({ [SENDER_AGENT_EXPLANATION_METADATA_KEY]: explanation });
}

/**
 * The title a creating call gave a new conversation, as the explanation of the opening message it
 * sends there. A title too long or not on one line gives none, leaving the sender's name alone.
 */
export function senderAgentExplanationFromTitle(title: string | undefined): string | undefined {
    const line = title?.trim();
    return Value.Check(senderAgentExplanationSchema, line) ? line : undefined;
}

/**
 * @deprecated Read {@link senderAgentTextShortOf} first; this is the line for clients without it.
 *
 * The explanation this message's metadata carries, or undefined when it carries none.
 */
export function senderAgentExplanationOf(
    metadata: AgentMessageMetadata | undefined,
): string | undefined {
    const value = ownMetadataValue(metadata, SENDER_AGENT_EXPLANATION_METADATA_KEY);
    return Value.Check(senderAgentExplanationSchema, value) ? value : undefined;
}

/**
 * The metadata key carrying the message said in far fewer words by the agent that sent it: the
 * same content at a much higher level, on at most four lines. A person reading either
 * conversation follows the work between agents by it, with the whole message one action away.
 * Like the sender ID it is attribution only and authorizes nothing.
 */
export const SENDER_AGENT_TEXT_SHORT_METADATA_KEY = "senderAgentTextShort";

/** The longest short text an agent may give for one message. */
export const MAX_SENDER_AGENT_TEXT_SHORT_LENGTH = 250;
/** The most lines of one short text. */
export const MAX_SENDER_AGENT_TEXT_SHORT_LINES = 4;

/** Up to four nonblank lines, as the API carries them. */
const senderAgentTextShortSchema = Type.String({
    minLength: 1,
    maxLength: MAX_SENDER_AGENT_TEXT_SHORT_LENGTH,
    pattern: "^[^\\u0000\\r\\n]+(\\n[^\\u0000\\r\\n]+){0,3}$",
});

/**
 * The `textShort` argument of `send_agent_message`: the message in far fewer words, in the
 * sender's own voice. Blank lines and surrounding spaces are dropped before it is checked.
 */
export const senderAgentTextShortMessageArgumentSchema = Type.String({
    minLength: 1,
    maxLength: MAX_SENDER_AGENT_TEXT_SHORT_LENGTH,
    description:
        '`text` said in far fewer words, shown with the message to people reading either conversation: the same message at a much higher level, in your own voice and the active form, never a description of it. Write "Should the feed group messages by sender?", not "Asks whether the feed should group messages by sender". One or two short sentences or up to 4 "- " bullets, at most 250 characters. Refer to agents by their ID.',
});

/**
 * The `textShort` argument of `create_agent` and `create_subtask`: the opening task in far fewer
 * words, preferably the steps the new agent will take.
 */
export const senderAgentTextShortTaskArgumentSchema = Type.String({
    minLength: 1,
    maxLength: MAX_SENDER_AGENT_TEXT_SHORT_LENGTH,
    description:
        '`text` said in far fewer words, for people reading either conversation: the same instructions at a much higher level, never a description of them. Prefer the steps it will take, one "- " bullet per line in the imperative; at most 4 lines and 250 characters. The title already says what it is for: do not repeat it. Example: "- Add textShort to the create tools\\n- Show it under the row\\n- Push and report the branch".',
});

/**
 * Stamp a short text on a message's metadata, with its first line, cut to fit, as the deprecated
 * one-line explanation older clients show. Its lines are trimmed and blank ones dropped first;
 * anything still over the limits is refused in words the sending model can act on.
 */
export function senderAgentTextShortMetadata(textShort: string): {
    readonly [SENDER_AGENT_TEXT_SHORT_METADATA_KEY]: string;
    readonly [SENDER_AGENT_EXPLANATION_METADATA_KEY]: string;
} {
    const lines = textShort
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    const short = lines.join("\n");
    if (!Value.Check(senderAgentTextShortSchema, short)) {
        throw new Error(
            `textShort must be one or two sentences or up to ${String(MAX_SENDER_AGENT_TEXT_SHORT_LINES)} "- " bullets, 1-${String(MAX_SENDER_AGENT_TEXT_SHORT_LENGTH)} characters.`,
        );
    }
    const first = lines[0]!;
    const explanation =
        first.length <= MAX_SENDER_AGENT_EXPLANATION_LENGTH
            ? first
            : `${first.slice(0, MAX_SENDER_AGENT_EXPLANATION_LENGTH - 1).trimEnd()}\u2026`;
    return Object.freeze({
        [SENDER_AGENT_TEXT_SHORT_METADATA_KEY]: short,
        [SENDER_AGENT_EXPLANATION_METADATA_KEY]: explanation,
    });
}

/** The short text this message's metadata carries, or undefined when it carries none. */
export function senderAgentTextShortOf(
    metadata: AgentMessageMetadata | undefined,
): string | undefined {
    const value = ownMetadataValue(metadata, SENDER_AGENT_TEXT_SHORT_METADATA_KEY);
    return Value.Check(senderAgentTextShortSchema, value) ? value : undefined;
}
