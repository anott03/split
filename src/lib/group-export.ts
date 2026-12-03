import { and, asc, desc, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { db, query } from "@/lib/db";
import { expense, expenseSplit, group, groupMember, user } from "@/lib/schema";

function selectGroupExport(groupId: string, userId: string) {
	const payer = alias(user, "payer");
	const participant = alias(user, "participant");

	// Require membership in the same query that reads the data. Left joins
	// preserve empty groups and transactions that have no remaining splits.
	return db
		.select({
			groupName: group.name,
			id: expense.id,
			kind: expense.kind,
			createdAt: expense.createdAt,
			description: expense.description,
			amountCents: expense.amountCents,
			payerId: expense.paidByUserId,
			payerName: payer.name,
			participantId: expenseSplit.userId,
			participantName: participant.name,
			splitCents: expenseSplit.amountCents,
		})
		.from(group)
		.innerJoin(groupMember, and(
			eq(groupMember.groupId, group.id),
			eq(groupMember.userId, userId),
		))
		.leftJoin(expense, eq(expense.groupId, group.id))
		.leftJoin(payer, eq(payer.id, expense.paidByUserId))
		.leftJoin(expenseSplit, eq(expenseSplit.expenseId, expense.id))
		.leftJoin(participant, eq(participant.id, expenseSplit.userId))
		.where(eq(group.id, groupId))
		.orderBy(desc(expense.createdAt), asc(expense.id), asc(expenseSplit.userId));
}

export type GroupExportRow = Awaited<ReturnType<typeof selectGroupExport>>[number];

/**
 * All transactions and splits for `groupId`, or no rows when the group
 * doesn't exist or `userId` isn't a member.
 */
export const loadGroupExport = Effect.fn("groups.loadGroupExport")(function* (
	groupId: string,
	userId: string,
) {
	const rows: GroupExportRow[] = yield* query("loadGroupExport", () =>
		selectGroupExport(groupId, userId),
	);
	return rows;
});

// Quoting handles delimiters and newlines; the apostrophe prevents
// spreadsheet formula evaluation in user-supplied text cells.
function csvCell(value: string | number | null): string {
	if (value === null) return "";
	if (typeof value === "number") return (value / 100).toFixed(2);
	const safe = /^[\t\r\n]|^[\s\x00-\x1f]*[=+@-]/u.test(value) ? `'${value}` : value;
	return `"${safe.replaceAll('"', '""')}"`;
}

export function groupTransactionsCsv(rows: readonly GroupExportRow[]): string {
	const lines = ["record_type,transaction_id,date_utc,description,amount_usd,member_id,member_name"];
	let previousId: string | null = null;
	for (const row of rows) {
		if (row.id === null) continue;
		const date = row.createdAt?.toISOString() ?? null;
		if (row.id !== previousId) {
			lines.push([
				row.kind, row.id, date, row.description,
				row.amountCents, row.payerId, row.payerName,
			].map(csvCell).join(","));
			previousId = row.id;
		}
		if (row.participantId !== null) {
			lines.push([
				row.kind === "settlement" ? "settlement_recipient" : "expense_split",
				row.id, date, null, row.splitCents, row.participantId, row.participantName,
			].map(csvCell).join(","));
		}
	}
	return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function groupExportFilename(name: string): string {
	const slug = name.normalize("NFKD").replace(/[^a-zA-Z0-9]+/g, "-")
		.slice(0, 80).replace(/^-+|-+$/g, "").toLowerCase();
	return `${slug || "group"}-transactions.csv`;
}
