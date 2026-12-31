import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { McpEnv } from "../../alchemy.run";
import { authenticate } from "./auth";
import { listGroups, listTransactions } from "./ledger";

const pageSize = z.number().int().min(1).max(100).default(25);
const id = z.string().min(1).max(256);
const cursor = z.strictObject({ createdAt: z.iso.datetime({ precision: 3 }), id });
const person = z.object({ id: z.string(), name: z.string() });
const readOnly = { readOnlyHint: true, openWorldHint: false };

const toolError = (text: string) => ({
	isError: true,
	content: [{ type: "text" as const, text }],
});

async function readTool<T extends Record<string, unknown>>(
	read: () => Promise<T | null>,
) {
	try {
		const result = await read();
		if (result === null) return toolError("Group not found.");
		return {
			structuredContent: result,
			content: [{ type: "text" as const, text: JSON.stringify(result) }],
		};
	} catch {
		console.error({ message: "Split MCP ledger read failed" });
		return toolError("Unable to read Split data.");
	}
}

function createServer({ DB: db, GROUP_LEDGER: ledger }: McpEnv, userId: string) {
	const server = new McpServer({ name: "split", version: "0.1.0" });
	server.registerTool(
		"list_groups",
		{
			description:
				"List the connected Split user's groups. Pass nextOffset as offset to continue, even if the current page is empty.",
			inputSchema: z.strictObject({
				limit: z.number().int().min(1).max(25).default(25),
				offset: z.number().int().nonnegative().default(0),
			}),
			outputSchema: z.object({
				groups: z.array(z.object({ id: z.string(), name: z.string() })),
				nextOffset: z.number().int().nullable(),
			}),
			annotations: readOnly,
		},
		({ limit, offset }) => readTool(() => listGroups(db, ledger, userId, { limit, offset })),
	);
	server.registerTool(
		"list_transactions",
		{
			description:
				"List expenses and settlements in a Split group, newest first. Amounts are signed USD cents. Pass nextBefore as before to continue.",
			inputSchema: z.strictObject({
				groupId: id,
				limit: pageSize,
				before: cursor.optional(),
			}),
			outputSchema: z.object({
				transactions: z.array(z.object({
					id: z.string(),
					kind: z.enum(["expense", "settlement"]),
					description: z.string(),
					amountCents: z.number().int(),
					createdAt: z.iso.datetime({ precision: 3 }),
					paidBy: person,
				})),
				nextBefore: cursor.nullable(),
			}),
			annotations: readOnly,
		},
		({ groupId, limit, before }) =>
			readTool(() => listTransactions(db, ledger, userId, { groupId, limit, before })),
	);
	return server;
}

async function handleRequest(request: Request, env: McpEnv): Promise<Response> {
	if (new URL(request.url).pathname !== "/mcp") {
		return new Response("Not found", { status: 404 });
	}
	// This pilot serves native clients with explicit credentials. It has no browser callers.
	if (request.headers.has("Origin")) {
		return new Response("Forbidden origin", { status: 403 });
	}
	const userId = await authenticate(request, env);
	if (!userId) {
		return new Response("Unauthorized", {
			status: 401,
			headers: { "WWW-Authenticate": 'Bearer realm="split-mcp"' },
		});
	}
	if (request.method !== "POST") {
		return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
	}

	const server = createServer(env, userId);
	const transport = new WebStandardStreamableHTTPServerTransport({
		enableJsonResponse: true,
		maxRequestBodySize: 64 * 1024,
	});
	try {
		await server.connect(transport);
		return await transport.handleRequest(request);
	} finally {
		await server.close();
	}
}

export default {
	async fetch(request, env) {
		let response: Response;
		try {
			response = await handleRequest(request, env);
		} catch {
			console.error({ message: "Split MCP request failed" });
			response = new Response("Internal server error", { status: 500 });
		}
		const result = new Response(response.body, response);
		result.headers.set("Cache-Control", "no-store");
		return result;
	},
} satisfies ExportedHandler<McpEnv>;
