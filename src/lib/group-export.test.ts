import assert from "node:assert/strict";
import { test } from "node:test";
import { csvCell, groupDataToCsv, groupExportFilename, exportGroupResponse, type GroupExportData, type GroupExportDependencies } from "./group-export";

const alice = { id: "a", name: "Alice", email: "alice@example.com" };
const bob = { id: "b", name: "Bob", email: "bob@example.com" };
const date = new Date("2026-01-02T00:00:00Z");
function fixture(): GroupExportData {
	return {
		group: { id: "g", name: "Trip", createdByUserId: "a" }, members: [alice, bob],
		expenses: [{ id: "e", description: 'Lunch, "friends"\nCafé', amountCents: 1001, createdAt: date, paidBy: alice,
			splits: [{ user: alice, amountCents: 501 }, { user: bob, amountCents: 500 }] }],
		settlements: [{ id: "s", amountCents: 200, createdAt: date, from: bob, to: alice }],
		balances: [{ amountCents: 300, debtor: bob, creditor: alice }],
	};
}
// Parse quoted newlines and escaped quotes to check the exported table.
function parse(csv: string): string[][] {
	const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false;
	for (let i = 1; i < csv.length; i++) {
		const ch = csv[i];
		if (ch === '"') {
			if (quoted && csv[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted;
		} else if (!quoted && ch === ",") { row.push(cell); cell = ""; }
		else if (!quoted && ch === "\r" && csv[i + 1] === "\n") {
			row.push(cell); rows.push(row); row = []; cell = ""; i++;
		} else cell += ch;
	}
	assert.equal(quoted, false);
	return rows;
}

test("preserves Unicode, quotes, newlines, all splits, settlements and balances", () => {
	const csv = groupDataToCsv(fixture());
	assert.equal(csv.charCodeAt(0), 0xfeff);
	const rows = parse(csv);
	assert.ok(rows.every(row => row.length === 14));
	assert.deepEqual(rows.slice(1).map(row => row[0]), ["group", "member", "member", "expense", "expense", "settlement", "balance"]);
	assert.equal(rows[4][5], 'Lunch, "friends"\nCafé');
	assert.equal(rows[4][4], date.toISOString());
	assert.equal(rows[4][6], "10.01");
	assert.equal(rows[4][13], "5.01");
	assert.equal(rows[5][13], "5.00");
	assert.deepEqual([rows[6][7], rows[6][10], rows[6][6]], ["b", "a", "2.00"]);
	assert.deepEqual([rows[7][7], rows[7][10], rows[7][6]], ["b", "a", "3.00"]);
});

test("retains empty groups and transactions without splits", () => {
	const data = fixture(); data.members = []; data.expenses = []; data.settlements = []; data.balances = [];
	assert.equal(parse(groupDataToCsv(data)).length, 2);
	data.expenses = fixture().expenses; data.expenses[0].splits = [];
	const rows = parse(groupDataToCsv(data));
	assert.equal(rows.length, 3); assert.equal(rows[2][13], "");
});

test("neutralizes formula prefixes and control characters", () => {
	for (const value of ["=1+1", "+cmd", "-cmd", "@SUM(A1)", "  =1", "\t=1", "\rtest", "\ntest", "\u0000=1"]) {
		assert.ok(csvCell(value).startsWith('"\''), value);
	}
	assert.equal(csvCell('Café, "friends"'), '"Café, ""friends"""');
});

test("bounds filenames and removes HTTP header injection characters", () => {
	assert.equal(groupExportFilename('Trip "\r\n/foo'), "Trip-foo-export.csv");
	assert.equal(groupExportFilename("日本"), "group-export.csv");
	assert.ok(groupExportFilename("a".repeat(200)).length <= 91);
});

function deps(overrides: Partial<GroupExportDependencies> = {}): GroupExportDependencies {
	return { getUserId: async () => "a", isMember: async () => true, loadData: async () => fixture(), ...overrides };
}

test("unauthenticated requests cannot check membership or read data", async () => {
	const response = await exportGroupResponse("g", deps({ getUserId: async () => null,
		isMember: async () => { assert.fail("membership should not run"); },
		loadData: async () => { assert.fail("data should not load"); } }));
	assert.equal(response.status, 401);
});

test("non-members cannot export another group's data", async () => {
	let loaded = false;
	const response = await exportGroupResponse("other", deps({ isMember: async (userId, groupId) => {
		assert.equal(userId, "a"); assert.equal(groupId, "other"); return false;
	}, loadData: async () => { loaded = true; return fixture(); } }));
	assert.equal(response.status, 403);
	assert.equal(loaded, false);
});

test("authorized exports use the requested group and private attachment headers", async () => {
	const response = await exportGroupResponse("g", deps({ loadData: async id => { assert.equal(id, "g"); return fixture(); } }));
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Content-Type"), "text/csv; charset=utf-8");
	assert.equal(response.headers.get("Cache-Control"), "private, no-store");
	assert.equal(response.headers.get("Content-Disposition"), 'attachment; filename="Trip-export.csv"');
	assert.equal(new Uint8Array(await response.arrayBuffer())[0], 0xef);
});

test("missing groups and failures do not expose private data", async () => {
	assert.equal((await exportGroupResponse("g", deps({ loadData: async () => null }))).status, 404);
	const response = await exportGroupResponse("g", deps({ loadData: async () => { throw new Error("private database details"); } }));
	assert.equal(response.status, 500);
	assert.equal(response.headers.get("Cache-Control"), "private, no-store");
	assert.ok(!(await response.text()).includes("private database details"));
});
