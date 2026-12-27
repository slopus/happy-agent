import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";

import {
    OpenAICompatibleProvider,
    assistantMessageFromEvents,
    type SessionContext,
    type SessionEvent,
    type SessionMessage,
    type SessionStream,
    type SessionTool,
} from "@/index.js";
import { testContext } from "./testContext.js";

const MODEL = "qwen/qwen4-35b";

const context: SessionContext = {
    instructions: "Caller-owned instructions.",
    messages: [{ role: "user", content: [{ type: "text", text: "Book a meeting." }] }],
};

const readTool: SessionTool = {
    name: "Read",
    description: "Read a file.",
    parameters: Type.Object({ file_path: Type.String() }),
};
const calendarTool: SessionTool = {
    name: "calendar_create_event",
    description: "Create a meeting on a calendar.",
    parameters: Type.Object({ title: Type.String({ description: "Name of the meeting." }) }),
    defer: true,
};
const musicTool: SessionTool = {
    name: "lookup",
    namespace: "music",
    description: "Find songs and albums.",
    parameters: Type.Object({ song: Type.String() }),
    searchKeywords: ["vinyl"],
    defer: true,
};
const searchTool: SessionTool = {
    name: "tool_search",
    description: "Find more tools.",
    parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Integer()) }),
    server: { type: "tool_search", execution: "client" },
};
const callTool: SessionTool = {
    name: "call_tool",
    description: "Call a tool that tool_search found.",
    parameters: Type.Object({ name: Type.String(), arguments: Type.Object({}) }),
    server: { type: "call_tool", execution: "client" },
};
const tools = [readTool, calendarTool, musicTool, searchTool, callTool];

describe("Chat Completions tool search", () => {
    it("sends only eager tools and names the deferred ones in the search description", async () => {
        const { requests } = await run([text("Hello.")]);

        expect(wireToolNames(requests[0])).toEqual(["Read", "tool_search", "call_tool"]);
        const description = requests[0].tools[1].function.description as string;
        expect(description).toContain("Find more tools.");
        expect(description).toContain("calendar_create_event, music__lookup");
        expect(JSON.stringify(requests[0])).not.toContain("Name of the meeting.");
    });

    it("sends every deferred tool when the caller supplies no search tool", async () => {
        const { requests } = await run([text("Hello.")], {
            tools: [readTool, calendarTool, musicTool],
        });
        expect(wireToolNames(requests[0])).toEqual([
            "Read",
            "calendar_create_event",
            "music__lookup",
        ]);
    });

    it("leaves the search tools out when nothing is deferred", async () => {
        const { requests } = await run([text("Hello.")], {
            tools: [readTool, searchTool, callTool],
        });
        expect(wireToolNames(requests[0])).toEqual(["Read"]);
    });

    it("refuses one search tool without the other", async () => {
        const { requests, events } = await run([text("Hello.")], {
            tools: [readTool, calendarTool, searchTool],
        });
        expect(requests).toHaveLength(0);
        expect(events.at(-1)).toMatchObject({ type: "done", state: "error" });
    });

    it("answers a search itself, then hands the found tool to the caller by its own name", async () => {
        const { requests, events, message } = await run([
            calls(["search-1", "tool_search", { query: "calendar meeting" }]),
            calls([
                "call-1",
                "call_tool",
                { name: "calendar_create_event", arguments: { title: "Sync" } },
            ]),
        ]);

        expect(requests).toHaveLength(2);
        // The tool list is the cached prefix, so a search must never change it.
        expect(requests[1].tools).toEqual(requests[0].tools);
        const [assistant, result] = requests[1].messages.slice(-2);
        expect(assistant).toMatchObject({
            role: "assistant",
            tool_calls: [{ id: "search-1", function: { name: "tool_search" } }],
        });
        expect(result).toMatchObject({ role: "tool", tool_call_id: "search-1" });
        expect(result.content).toContain("calendar_create_event");
        expect(result.content).toContain("Name of the meeting.");
        expect(result.content).not.toContain("music");

        expect(events.at(-1)).toMatchObject({ type: "done", state: "tool_call" });
        expect(clientCalls(message)).toEqual([
            expect.objectContaining({
                callId: "call-1",
                name: "calendar_create_event",
                arguments: '{"title":"Sync"}',
            }),
        ]);
        expect(events).toContainEqual(
            expect.objectContaining({
                type: "toolcall_start",
                callId: "search-1",
                name: "tool_search",
                server: true,
            }),
        );
    });

    it("restores a found tool's namespace", async () => {
        const { message } = await run([
            calls(["call-1", "call_tool", { name: "music__lookup", arguments: { song: "A" } }]),
        ]);
        expect(clientCalls(message)).toEqual([
            expect.objectContaining({ name: "lookup", namespace: "music" }),
        ]);
    });

    it("accepts a deferred tool the model calls directly", async () => {
        const { message } = await run([calls(["call-1", "calendar_create_event", { title: "A" }])]);
        expect(clientCalls(message)).toEqual([
            expect.objectContaining({
                name: "calendar_create_event",
                arguments: '{"title":"A"}',
            }),
        ]);
    });

    it("accepts arguments the model encoded as a JSON string", async () => {
        const { message } = await run([
            calls([
                "call-1",
                "call_tool",
                { name: "calendar_create_event", arguments: '{"title":"A"}' },
            ]),
        ]);
        expect(clientCalls(message)[0]).toMatchObject({ arguments: '{"title":"A"}' });
    });

    it("tells the model about an unknown tool instead of failing the turn", async () => {
        const { requests, events } = await run([
            calls(["call-1", "call_tool", { name: "calender", arguments: {} }]),
            text("I could not find it."),
        ]);
        expect(requests).toHaveLength(2);
        expect(requests[1].messages.at(-1)).toMatchObject({
            role: "tool",
            tool_call_id: "call-1",
            content: expect.stringContaining('No tool is named "calender"'),
        });
        expect(events).toContainEqual(
            expect.objectContaining({ type: "toolcall_result_end", isError: true }),
        );
        expect(events.at(-1)).toMatchObject({ type: "done", state: "normal" });
    });

    it("tells the model when a search matches nothing or is malformed", async () => {
        const { requests } = await run([
            calls(["search-1", "tool_search", { query: "zzzz" }], ["search-2", "tool_search", {}]),
            text("Nothing found."),
        ]);
        const results = requests[1].messages.filter(
            (message: { role: string }) => message.role === "tool",
        );
        expect(results.map((message: { content: string }) => message.content)).toEqual([
            expect.stringContaining("No tool matched"),
            expect.stringContaining("query"),
        ]);
    });

    it("ends the run when a search came with work for the caller", async () => {
        const { requests, events, message } = await run([
            calls(
                ["search-1", "tool_search", { query: "calendar" }],
                ["read-1", "Read", { file_path: "a.ts" }],
            ),
        ]);
        expect(requests).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({ type: "done", state: "tool_call" });
        expect(clientCalls(message)).toEqual([expect.objectContaining({ callId: "read-1" })]);

        const next = await run([text("Done.")], {
            messages: [
                ...context.messages,
                message!,
                { role: "tool", callId: "read-1", content: [{ type: "text", text: "file" }] },
            ],
        });
        const wire = next.requests[0].messages.slice(2);
        expect(wire.map((item: { role: string }) => item.role)).toEqual([
            "assistant",
            "tool",
            "tool",
        ]);
        expect(wire[0].tool_calls).toHaveLength(2);
        expect(wire.slice(1).map((item: { tool_call_id: string }) => item.tool_call_id)).toEqual([
            "search-1",
            "read-1",
        ]);
    });

    it("replays stored history with the bytes the endpoint already cached", async () => {
        const first = await run([
            calls(["search-1", "tool_search", { query: "calendar" }]),
            calls(["search-2", "tool_search", { query: "songs" }]),
            calls(["call-1", "call_tool", { name: "calendar_create_event", arguments: {} }]),
        ]);
        const next = await run([text("Booked.")], {
            messages: [
                ...context.messages,
                first.message!,
                { role: "tool", callId: "call-1", content: [{ type: "text", text: "ok" }] },
            ],
        });
        const cached = first.requests[2].messages;
        expect(next.requests[0].messages.slice(0, cached.length)).toEqual(cached);
        expect(next.requests[0].messages.slice(cached.length)).toEqual([
            {
                role: "assistant",
                tool_calls: [
                    {
                        id: "call-1",
                        type: "function",
                        function: {
                            name: "call_tool",
                            arguments: '{"name":"calendar_create_event","arguments":{}}',
                        },
                    },
                ],
            },
            { role: "tool", tool_call_id: "call-1", content: "ok" },
        ]);
    });

    it("keeps one response whole when storage pairs each search with its result", async () => {
        const { message } = await run([
            calls(
                ["read-1", "Read", { file_path: "a.ts" }],
                ["search-1", "tool_search", { query: "calendar" }],
                ["search-2", "tool_search", { query: "songs" }],
            ),
        ]);
        const [read, first, second, firstResult, secondResult] = message!.content;
        const next = await run([text("Done.")], {
            messages: [
                ...context.messages,
                {
                    role: "assistant",
                    content: [read!, first!, firstResult!, second!, secondResult!],
                },
                { role: "tool", callId: "read-1", content: [{ type: "text", text: "file" }] },
            ],
        });
        const wire = next.requests[0].messages.slice(2);
        expect(wire.map((item: { role: string }) => item.role)).toEqual([
            "assistant",
            "tool",
            "tool",
            "tool",
        ]);
        expect(wire[0].tool_calls.map((call: { id: string }) => call.id)).toEqual([
            "read-1",
            "search-1",
            "search-2",
        ]);
    });

    it("drops a search that was interrupted before it was answered", async () => {
        const { requests } = await run([text("Hello again.")], {
            messages: [
                ...context.messages,
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_call",
                            callId: "search-1",
                            name: "tool_search",
                            arguments: "{}",
                            server: true,
                        },
                    ],
                },
                { role: "user", content: [{ type: "text", text: "Hi?" }] },
            ],
        });
        expect(requests[0].messages.map((item: { role: string }) => item.role)).toEqual([
            "system",
            "user",
            "user",
        ]);
    });

    it("keeps call IDs distinct when an endpoint restarts them in every response", async () => {
        const { requests, message } = await run([
            calls(["call_0", "tool_search", { query: "calendar" }]),
            calls(["call_0", "tool_search", { query: "songs" }]),
            calls(["call_0", "call_tool", { name: "calendar_create_event", arguments: {} }]),
        ]);
        const ids = message!.content.flatMap((block) =>
            block.type === "tool_call" ? [block.callId] : [],
        );
        expect(new Set(ids).size).toBe(3);
        const answered = requests[2].messages.flatMap((item: { tool_call_id?: string }) =>
            item.tool_call_id === undefined ? [] : [item.tool_call_id],
        );
        expect(answered).toEqual(ids.slice(0, 2));
    });

    it("retries only the failed request after a search", async () => {
        const { requests, events } = await run(
            [
                calls(["search-1", "tool_search", { query: "calendar" }]),
                () => new Response("{}", { status: 503 }),
                text("Done."),
            ],
            { retries: 1 },
        );
        expect(requests).toHaveLength(3);
        expect(requests[2]).toEqual(requests[1]);
        expect(events.at(-1)).toMatchObject({ type: "done", state: "normal" });
        expect(
            assistantMessageFromEvents(events)!.content.filter(
                (block) => block.type === "tool_result",
            ),
        ).toHaveLength(1);
    });

    it("stops a model that only ever searches", async () => {
        const { requests, events } = await run([
            calls(["search", "tool_search", { query: "calendar" }]),
        ]);
        expect(requests).toHaveLength(9);
        expect(events.at(-1)).toMatchObject({
            type: "done",
            state: "error",
            message: "Example kept searching for tools without using one.",
        });
    });
});

type Responder = () => Response;

/** Runs one turn; the last responder keeps answering when the session asks again. */
async function run(
    responders: readonly Responder[],
    options: {
        tools?: readonly SessionTool[];
        messages?: readonly SessionMessage[];
        retries?: number;
    } = {},
) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- decoded request bodies
    const requests: any[] = [];
    const provider = new OpenAICompatibleProvider({
        apiKey: "test-key",
        endpoint: "https://endpoint.example/v1",
        vendor: "Example",
        models: [{ id: MODEL }],
        inferenceMaxRetries: options.retries ?? 0,
        waitForInferenceRetry: async () => {},
        fetch: async (_input, init) => {
            requests.push(JSON.parse(String(init?.body)));
            return responders[Math.min(requests.length, responders.length) - 1]!();
        },
    });
    const session = await provider.session("search", {
        instructions: context.instructions,
        tools: options.tools ?? tools,
    });
    try {
        const events = await collect(
            session.run(testContext, {
                context: { ...context, messages: options.messages ?? context.messages },
            }),
        );
        return { requests, events, message: assistantMessageFromEvents(events) };
    } finally {
        session.destroy();
    }
}

function clientCalls(message: ReturnType<typeof assistantMessageFromEvents>) {
    return (message?.content ?? []).filter(
        (block) => block.type === "tool_call" && block.server !== true,
    );
}

function wireToolNames(request: { tools: { function: { name: string } }[] }): string[] {
    return request.tools.map((tool) => tool.function.name);
}

async function collect(stream: SessionStream): Promise<SessionEvent[]> {
    const events: SessionEvent[] = [];
    for await (const event of stream) events.push(event);
    return events;
}

function text(value: string): Responder {
    return () => sse([{ content: value }], "stop");
}

function calls(...items: readonly (readonly [string, string, unknown])[]): Responder {
    return () =>
        sse(
            items.map(([id, name, args], index) => ({
                tool_calls: [
                    {
                        index,
                        id,
                        type: "function",
                        function: { name, arguments: JSON.stringify(args) },
                    },
                ],
            })),
            "tool_calls",
        );
}

function sse(deltas: readonly object[], finish: string): Response {
    const chunks = [
        ...deltas.map((delta) => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
        { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        { choices: [], usage: { prompt_tokens: 40, completion_tokens: 9 } },
    ];
    return new Response(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
    );
}
