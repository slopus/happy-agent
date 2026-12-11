import { defineAgentTool } from "@slopus/happy-agent-base";
import { genUiPresentationSchema } from "@slopus/happy-agent-client";
import { Type } from "@sinclair/typebox";

import { compileChatGenUi } from "../impl/compileChatGenUi.js";

/** Show existing Gen UI directly in the response, with no artifact or external side effect. */
export function genUiTool() {
    return defineAgentTool({
        name: "gen_ui",
        defer: true,
        capabilities: [
            "Show native Gen UI cards directly in the conversation without creating an artifact.",
        ],
        searchKeywords: ["gen ui", "card", "chart", "stats", "table", "choices", "inline", "diff"],
        // Short by decision: the guide, not the description, says how to write a card, and the
        // daemon validates the card against the catalog rather than a schema the model reads.
        description:
            'Show a native Gen UI card in this conversation, drawn in your reply exactly as you wrote it: the preferred way to show a structured result, such as numbers to compare, statuses, options to pick from, a before and after, a diff or a chart. Read GENUI.md beside the Happy Agent documentation README before your first card. Pass the root node itself as the arguments, such as {"type":"card","title":"Summary","children":[{"type":"stat","label":"Users","value":"42"}]}, not a string or a document, genui or root wrapper. The server checks the card and names each problem by its node path. It is not an artifact and nothing opens it anywhere else: make an artifact only when the person explicitly asks for one. Say the card\'s main point in your reply.',
        parameters: Type.Object(
            { type: Type.String({ minLength: 1 }) },
            { additionalProperties: true },
        ),
        returnType: Type.Object({
            shown: Type.Literal(true),
            presentation: genUiPresentationSchema,
        }),
        durable: true,
        shouldReviewInAutoMode: () => false,
        execute: async (_ctx, input) => ({
            shown: true as const,
            presentation: compileChatGenUi(JSON.stringify({ genui: 1, root: input })),
        }),
        toLLM: (result) => [
            {
                type: "text" as const,
                text: `The user sees this Gen UI directly in this chat; no artifact was created.${result.presentation.document.fallback === undefined ? "" : ` ${result.presentation.document.fallback}`}`,
            },
        ],
    });
}
