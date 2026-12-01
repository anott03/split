import type { ExpenseRow, SettlementRow } from "@/lib/expenses";
import { centsToDecimal } from "@/lib/format";

const HEADER = [
	"date",
	"kind",
	"description",
	"paid_by",
	"paid_by_email",
	"total",
	"participant",
	"participant_email",
	"share",
];

/**
 * Quote a CSV field. Fields that a spreadsheet would treat as a formula
 * get a leading apostrophe to block formula injection.
 */
function escapeField(value: string): string {
	const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
	return `"${safe.replace(/"/g, '""')}"`;
}

function isoDate(date: Date): string {
	return date.toISOString().slice(0, 10);
}

/**
 * Build a CSV of every expense and settlement in a group, with one row per
 * split. Rows are sorted newest first.
 */
export function buildGroupCsv(
	expenses: ExpenseRow[],
	settlements: SettlementRow[],
): string {
	type Row = { createdAt: Date; fields: string[] };
	const rows: Row[] = [];

	for (const e of expenses) {
		for (const s of e.splits) {
			rows.push({
				createdAt: e.createdAt,
				fields: [
					isoDate(e.createdAt),
					"expense",
					e.description,
					e.paidBy.name,
					e.paidBy.email,
					centsToDecimal(e.amountCents),
					s.user.name,
					s.user.email,
					centsToDecimal(s.amountCents),
				],
			});
		}
	}

	for (const s of settlements) {
		rows.push({
			createdAt: s.createdAt,
			fields: [
				isoDate(s.createdAt),
				"settlement",
				"Settlement",
				s.from.name,
				s.from.email,
				centsToDecimal(s.amountCents),
				s.to.name,
				s.to.email,
				centsToDecimal(s.amountCents),
			],
		});
	}

	// Stable sort keeps split rows of one expense together.
	rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

	return [HEADER, ...rows.map((r) => r.fields)]
		.map((fields) => fields.map(escapeField).join(","))
		.join("\r\n")
		.concat("\r\n");
}
