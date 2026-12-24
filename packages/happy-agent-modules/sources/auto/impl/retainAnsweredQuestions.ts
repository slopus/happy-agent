import type { AutoEvidenceEntry } from "../AutoReviewTranscript.js";
import {
    hasCompleteUserEvidence,
    isTrustedUserEvidence,
    type AutoTranscriptMessage,
} from "./createAutoPermissionTranscript.js";

/** Ends the entries kept from before a compaction, and tells the reviewer what they are. */
export const ANSWERS_KEPT_ACROSS_COMPACTION =
    "The conversation was compacted here. The entries above are kept from before it: the person's own messages, and their answers to interactive questions, each after the question the agent asked. Everything else from before it is not shown, and the agent's history may hold earlier messages from the person.";

/**
 * What a compaction keeps of an agent's evidence so that a person's answers stay verifiable.
 *
 * An ordinary message of the person survives in History as theirs, where a reviewer can read it.
 * An answer to an interactive question does not: History records it as tool output, which proves
 * nothing, so the archive is the only record that can attest it. Without an answer there is
 * nothing to keep. With one, everything the person said is kept, because any of it may limit,
 * correct or withdraw what they answered, and each answer is kept right after its question.
 *
 * It is all or nothing. If an answer's question cannot be identified by its call ID, or the
 * person's words and the questions do not all fit whole in the review transcript, nothing is kept,
 * and a reviewer finds no authorization rather than part of one. The same holds for questions that
 * were open at the same time: their results are archived in call order, not in the order the person
 * answered, so a refusal could end up looking older than the approval it withdrew.
 */
export function retainAnsweredQuestions(
    messages: readonly AutoTranscriptMessage[],
): readonly AutoEvidenceEntry[] {
    const retained: AutoEvidenceEntry[] = [];
    let answered = false;
    let lastKept = -1;
    for (const [index, message] of messages.entries()) {
        if (!isTrustedUserEvidence(message)) continue;
        if (message.role !== "user") {
            const question = questionOf(message, messages);
            if (question === undefined) return [];
            const asked = messages.indexOf(question);
            if (asked < lastKept || asked > index) return [];
            retained.push(messageEntry(question, false));
            answered = true;
        }
        retained.push(messageEntry(message, true));
        lastKept = index;
    }
    if (!answered) return [];
    const note: AutoTranscriptMessage = {
        role: "compaction",
        blocks: [{ type: "text", text: ANSWERS_KEPT_ACROSS_COMPACTION }],
    };
    retained.push(messageEntry(note, false));
    return hasCompleteUserEvidence(retained.map(({ entry }) => entry)) ? retained : [];
}

/** The one tool call an answer belongs to, or `undefined` when that is missing or ambiguous. */
function questionOf(
    answer: AutoTranscriptMessage,
    messages: readonly AutoTranscriptMessage[],
): AutoTranscriptMessage | undefined {
    const callIds = answer.blocks.flatMap((block) =>
        block.type === "tool_result" ? [block.toolCallId] : [],
    );
    const callId = callIds[0];
    if (callIds.length !== 1 || callId === undefined) return undefined;
    const questions = messages.filter((message) =>
        message.blocks.some((block) => block.type === "tool_call" && block.id === callId),
    );
    return questions.length === 1 ? questions[0] : undefined;
}

function messageEntry(
    entry: AutoTranscriptMessage,
    trustedUserEvidence: boolean,
): AutoEvidenceEntry {
    return {
        category: "message",
        entry,
        trustedUserEvidence,
        trustedUserEvidenceTruncated: false,
    };
}
