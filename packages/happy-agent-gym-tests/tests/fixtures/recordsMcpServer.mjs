// A stdio MCP server with a large, paged catalog: 62 plain tools, then `create_records`, whose input
// schema nests the way a real "create pages" tool's does. Every tool only answers with its own name.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PAGE_SIZE = 25;

/** An attachment inside a list, inside a field, inside a record, inside the list of records. */
const attachment = {
    type: "object",
    properties: { file: { type: "object", properties: { id: { type: "string" } } } },
};
const fieldValue = {
    anyOf: [
        { type: "string" },
        { type: "array", items: { anyOf: [{ type: "string" }, attachment] } },
    ],
};
const tools = [
    ...Array.from({ length: 62 }, (_, index) => ({
        name: `plain_${String(index + 1)}`,
        description: "Do nothing.",
        inputSchema: { type: "object", properties: {} },
    })),
    {
        name: "create_records",
        description: "Create records.",
        inputSchema: {
            type: "object",
            properties: {
                records: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: {
                            fields: { type: "object", additionalProperties: fieldValue },
                        },
                    },
                },
            },
            required: ["records"],
        },
    },
];

const server = new Server(
    { name: "records-server", version: "1.0.0" },
    { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const start = Number(request.params?.cursor ?? 0);
    const end = start + PAGE_SIZE;
    return {
        tools: tools.slice(start, end),
        ...(end < tools.length ? { nextCursor: String(end) } : {}),
    };
});
server.setRequestHandler(CallToolRequestSchema, async (request) => ({
    content: [{ type: "text", text: `ran ${request.params.name}` }],
}));
await server.connect(new StdioServerTransport());
