// Run with pnpm exec tsx scripts/verify-mcp.ts. No Cloudflare account is needed.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { GroupLedger } from "../src/do/worker";

const root = fileURLToPath(new URL("../", import.meta.url));
const token = randomBytes(32).toString("hex");
const authorization = `Bearer ${token}`;

async function bundle(entry: string) {
	const { outputFiles } = await build({
		absWorkingDir: root,
		entryPoints: [entry],
		bundle: true,
		write: false,
		format: "esm",
		conditions: ["workerd", "worker", "browser"],
		external: ["cloudflare:workers", "node:*"],
	});
	return outputFiles[0].text;
}

async function main() {
	const [mcpScript, ledgerScript] = await Promise.all([
		bundle("src/mcp/worker.ts"),
		bundle("src/do/worker.ts"),
	]);
	const workerOptions = {
		modules: true,
		compatibilityDate: "2026-08-25",
		compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
		d1Databases: { DB: "split-mcp-local" },
	};
	const miniflare = new Miniflare(convertV4MiniflareOptions({
		host: "127.0.0.1",
		port: 0,
		workers: [
			{
				...workerOptions,
				name: "split-mcp",
				script: mcpScript,
				durableObjects: { GROUP_LEDGER: { className: "GroupLedger", scriptName: "ledger" } },
				bindings: { SPLIT_MCP_TOKEN: token, SPLIT_MCP_USER_ID: "pilot" },
			},
			{
				...workerOptions,
				name: "ledger",
				script: ledgerScript,
				durableObjects: { GROUP_LEDGER: { className: "GroupLedger", useSQLite: true } },
			},
		],
	}));
	const client = new Client({ name: "verify-split-mcp", version: "0.1.0" });
	try {
		const db = await miniflare.getD1Database("DB", "split-mcp");
		const migrations = new URL("../drizzle/", import.meta.url);
		for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
			const sql = await readFile(new URL(file, migrations), "utf8");
			for (const part of sql.split("--> statement-breakpoint")) {
				if (part.trim()) await db.prepare(part.trim()).run();
			}
		}
		await db.batch([
			db.prepare(`INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES
				('pilot', 'Pilot', 'pilot@example.test', 1, 1, 1),
				('other', 'Other', 'other@example.test', 1, 1, 1)`),
			db.prepare(`INSERT INTO app_group (id, name, created_by_user_id, created_at, updated_at) VALUES
				('shared', 'Shared', 'pilot', 1, 1),
				('stale', 'Private', 'other', 1, 1)`),
			db.prepare(`INSERT INTO user (id, name, email, email_verified, created_at, updated_at, placeholder_group_id)
				VALUES ('guest', 'Guest', 'guest@split.invalid', 0, 1, 1, 'shared')`),
			db.prepare(`INSERT INTO group_member (id, group_id, user_id, joined_at) VALUES
				('pilot-shared', 'shared', 'pilot', 1),
				('other-shared', 'shared', 'other', 1),
				('other-stale', 'stale', 'other', 1)`),
			db.prepare(`INSERT INTO expense (id, group_id, description, amount_cents, paid_by_user_id, kind, created_at, updated_at) VALUES
				('a-refund', 'shared', 'Refund', -250, 'guest', 'expense', 1, 1),
				('b-payment', 'shared', 'Payment', 100, 'other', 'settlement', 1, 1)`),
			db.prepare(`INSERT INTO expense_split (id, expense_id, user_id, amount_cents) VALUES
				('refund-split', 'a-refund', 'other', -250),
				('payment-split', 'b-payment', 'pilot', 100)`),
		]);
		const ledger = await miniflare.getDurableObjectNamespace("GROUP_LEDGER", "split-mcp");
		const getLedger = (id: string) => {
			const stub = ledger.get(ledger.idFromName(id));
			// Miniflare's untyped namespace omits the exported class's RPC methods.
			return stub as typeof stub & Pick<GroupLedger, "getGroupSummary" | "createExpense">;
		};
		const stale = getLedger("stale");
		const summary = await stale.getGroupSummary({ groupId: "stale", actorUserId: "other" });
		assert.equal(summary.ok, true);
		// Simulate a directory row that disagrees with the authoritative DO.
		await db.prepare(`INSERT INTO group_member (id, group_id, user_id, joined_at)
			VALUES ('pilot-stale', 'stale', 'pilot', 1)`).run();

		const shared = getLedger("shared");
		const created = await shared.createExpense({
			groupId: "shared",
			actorUserId: "pilot",
			description: "Only in the ledger",
			amountCents: 450,
			paidById: "pilot",
			transactionDateMs: 2_000,
			splits: [{ participantId: "other", amountCents: 450 }],
		});
		assert.ok(created.ok);
		assert.equal(await db.prepare("SELECT id FROM expense WHERE id = ?")
			.bind(created.data.expenseId).first(), null);

		const url = new URL("/mcp", await miniflare.ready);
		const wrongRoute = await fetch(new URL("/", url));
		assert.equal(wrongRoute.status, 404);
		await wrongRoute.body?.cancel();
		for (const [headers, status] of [
			[{}, 401],
			[{ Authorization: "Bearer " + "0".repeat(64) }, 401],
			[{ Authorization: authorization, Origin: "https://browser.example" }, 403],
		] as const) {
			const response = await fetch(url, { method: "POST", headers });
			assert.equal(response.status, status);
			assert.equal(response.headers.get("cache-control"), "no-store");
			if (status === 401) {
				assert.equal(response.headers.get("www-authenticate"), 'Bearer realm="split-mcp"');
			}
			await response.body?.cancel();
		}
		for (const method of ["GET", "DELETE"]) {
			const response = await fetch(url, { method, headers: { Authorization: authorization } });
			assert.equal(response.status, 405);
			assert.equal(response.headers.get("allow"), "POST");
			await response.body?.cancel();
		}
		const oversized = await fetch(url, {
			method: "POST",
			headers: {
				Authorization: authorization,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: " ".repeat(64 * 1024 + 1),
		});
		assert.equal(oversized.status, 413);
		await oversized.body?.cancel();

		await client.connect(new StreamableHTTPClientTransport(url, {
			requestInit: { headers: { Authorization: authorization } },
		}));
		await client.ping();
		const { tools } = await client.listTools();
		assert.deepEqual(tools.map(({ name }) => name).sort(), ["list_groups", "list_transactions"]);

		const call = (name: string, args: Record<string, unknown>) =>
			client.callTool({ name, arguments: args });
		const firstGroups = await call("list_groups", { limit: 1 });
		assert.deepEqual(firstGroups.structuredContent, {
			groups: [{ id: "shared", name: "Shared" }], nextOffset: 1,
		});
		const secondGroups = await call("list_groups", { offset: 1 });
		assert.deepEqual(secondGroups.structuredContent, { groups: [], nextOffset: null });

		const first = await call("list_transactions", { groupId: "shared", limit: 2 });
		const cursor = { id: "b-payment", createdAt: "1970-01-01T00:00:01.000Z" };
		assert.deepEqual(first.structuredContent, {
			transactions: [
				{
					id: created.data.expenseId, kind: "expense", description: "Only in the ledger",
					amountCents: 450, createdAt: "1970-01-01T00:00:02.000Z",
					paidBy: { id: "pilot", name: "Pilot" },
				},
				{
					...cursor, kind: "settlement", description: "Payment", amountCents: 100,
					paidBy: { id: "other", name: "Other" },
				},
			],
			nextBefore: cursor,
		});
		const second = await call("list_transactions", { groupId: "shared", before: cursor });
		assert.deepEqual(second.structuredContent, {
			transactions: [{
				...cursor, id: "a-refund", kind: "expense", description: "Refund",
				amountCents: -250, paidBy: { id: "guest", name: "Guest" },
			}],
			nextBefore: null,
		});
		for (const groupId of ["stale", "missing"]) {
			const denied = await call("list_transactions", { groupId });
			assert.equal(denied.isError, true);
			assert.deepEqual(denied.content, [{ type: "text", text: "Group not found." }]);
		}
		const injectedActor = await call("list_transactions", {
			groupId: "stale", actorUserId: "other",
		});
		assert.equal(injectedActor.isError, true);
		await db.prepare("UPDATE user SET placeholder_group_id = 'shared' WHERE id = 'pilot'").run();
		const placeholderAccount = await fetch(url, {
			method: "POST", headers: { Authorization: authorization },
		});
		assert.equal(placeholderAccount.status, 401);
		await placeholderAccount.body?.cancel();
		console.log("MCP verification passed");
	} finally {
		try {
			await client.close();
		} finally {
			await miniflare.dispose();
		}
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
