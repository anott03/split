import { inArray } from "drizzle-orm";
import { Data, Effect } from "effect";
import type { DoErrorCode, GroupExportWire } from "@/do/types";
import { chunkArray, db, query } from "@/lib/db";
import { callGroupDoRaw } from "@/lib/group-do";
import { buildNameMap } from "@/lib/history";
import { user } from "@/lib/schema";

export type GroupExportRow = {
	id: string | null;
	kind: "expense" | "settlement" | null;
	createdAt: Date | null;
	description: string | null;
	amountCents: number | null;
	payerId: string | null;
	payerName: string | null;
	participantId: string | null;
	participantName: string | null;
	splitCents: number | null;
};

export type GroupExportResult = {
	groupName: string;
	rows: GroupExportRow[];
};

export class GroupExportError extends Data.TaggedError("GroupExportError")<{
	readonly groupId: string;
	readonly code: DoErrorCode;
	readonly message: string;
}> {}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * All transactions and splits for `groupId`, or `null` when the group
 * doesn't exist or `userId` isn't a member.
 */
export const loadGroupExport = Effect.fn("groups.loadGroupExport")(function* (
	groupId: string,
	userId: string,
) {
	const result = yield* callGroupDoRaw<GroupExportWire>(
		"getExportData",
		groupId,
		(stub) =>
			stub.getExportData({
				groupId,
				actorUserId: userId,
			}),
	);

	if (!result.ok) {
		if (result.code === "NOT_MEMBER" || result.code === "NOT_FOUND") {
			return null;
		}
		return yield* Effect.fail(
			new GroupExportError({
				groupId,
				code: result.code,
				message: result.error,
			}),
		);
	}

	const referencedIds = result.data.referencedRealUserIds;
	const realUsers =
		referencedIds.length > 0
			? (
					yield* Effect.forEach(chunkArray(referencedIds), (chunk) =>
						query("selectExportUserNames", () =>
							db
								.select({ id: user.id, name: user.name })
								.from(user)
								.where(inArray(user.id, chunk)),
						),
					)
				).flat()
			: [];
	const nameById = buildNameMap(realUsers, result.data.placeholders);
	const nameFor = (id: string) => nameById.get(id) ?? "Unknown user";

	const expenses = [...result.data.expenses].sort(
		(a, b) => b.createdAt - a.createdAt || compareStrings(a.id, b.id),
	);
	const rows: GroupExportRow[] = [];
	for (const expense of expenses) {
		const createdAt = new Date(expense.createdAt);
		const payerId = expense.paidById;
		const payerName = nameFor(payerId);
		const splits = [...expense.splits].sort((a, b) =>
			compareStrings(a.participantId, b.participantId),
		);
		if (splits.length === 0) {
			rows.push({
				id: expense.id,
				kind: expense.kind,
				createdAt,
				description: expense.description,
				amountCents: expense.amountCents,
				payerId,
				payerName,
				participantId: null,
				participantName: null,
				splitCents: null,
			});
			continue;
		}
		for (const split of splits) {
			rows.push({
				id: expense.id,
				kind: expense.kind,
				createdAt,
				description: expense.description,
				amountCents: expense.amountCents,
				payerId,
				payerName,
				participantId: split.participantId,
				participantName: nameFor(split.participantId),
				splitCents: split.amountCents,
			});
		}
	}

	return {
		groupName: result.data.groupName,
		rows,
	} satisfies GroupExportResult;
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
