import type { Balance, ExpenseRow, SettlementRow, UserSummary } from "./expenses";
import type { GroupSummary } from "./groups";

export type GroupExportData = {
	group: GroupSummary;
	members: UserSummary[];
	expenses: ExpenseRow[];
	settlements: SettlementRow[];
	balances: Balance[];
};

// Quote every field and neutralize formulas, including those after whitespace.
export function csvCell(value: string): string {
	const safe = /^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
	return '"' + safe.replaceAll('"', '""') + '"';
}

export function groupExportFilename(name: string): string {
	const slug = name.normalize("NFKD").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
	return (slug || "group") + "-export.csv";
}

export function groupDataToCsv(data: GroupExportData): string {
	const rows: string[][] = [[
		"record_type", "group_id", "group_name", "transaction_id", "date_utc",
		"description", "amount_usd", "from_user_id", "from_user_name",
		"from_user_email", "to_user_id", "to_user_name", "to_user_email", "split_amount_usd",
	]];
	const person = (user?: UserSummary) => user ? [user.id, user.name, user.email] : ["", "", ""];
	const money = (cents: number) => (cents / 100).toFixed(2);
	const add = (type: string, id: string, date: string, description: string, amount: string,
		from?: UserSummary, to?: UserSummary, share = "") => {
		rows.push([type, data.group.id, data.group.name, id, date, description, amount, ...person(from), ...person(to), share]);
	};
	// Preserve metadata even when the group has no transactions.
	add("group", "", "", "", "");
	for (const member of data.members) add("member", "", "", "", "", undefined, member);
	for (const expense of data.expenses) {
		const splits = expense.splits.length ? expense.splits : [undefined];
		for (const split of splits) add("expense", expense.id, expense.createdAt.toISOString(),
			expense.description, money(expense.amountCents), expense.paidBy, split?.user,
			split ? money(split.amountCents) : "");
	}
	for (const settlement of data.settlements) add("settlement", settlement.id,
		settlement.createdAt.toISOString(), "settle up", money(settlement.amountCents), settlement.from, settlement.to);
	for (const balance of data.balances) add("balance", "", "", "", money(balance.amountCents), balance.debtor, balance.creditor);
	// BOM lets spreadsheet applications detect Unicode names correctly.
	return "\uFEFF" + rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export type GroupExportDependencies = {
	getUserId(): Promise<string | null>;
	isMember(userId: string, groupId: string): Promise<boolean>;
	loadData(groupId: string): Promise<GroupExportData | null>;
};

export async function exportGroupResponse(groupId: string, deps: GroupExportDependencies): Promise<Response> {
	const headers = { "Cache-Control": "private, no-store" };
	try {
		const userId = await deps.getUserId();
		if (!userId) return new Response("Not authenticated", { status: 401, headers });
		if (!(await deps.isMember(userId, groupId))) {
			return new Response("You are not a member of this group", { status: 403, headers });
		}
		const data = await deps.loadData(groupId);
		if (!data) return new Response("Group not found", { status: 404, headers });
		return new Response(groupDataToCsv(data), { headers: {
			...headers,
			"Content-Type": "text/csv; charset=utf-8",
			"Content-Disposition": 'attachment; filename="' + groupExportFilename(data.group.name) + '"',
			"X-Content-Type-Options": "nosniff",
		} });
	} catch {
		return new Response("Unable to export group data. Please try again.", { status: 500, headers });
	}
}
