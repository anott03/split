// Pure history hydration/formatting helpers. Safe to import from both server
// and client components: this module must never import `next/headers`,
// `@/lib/db`, or `cloudflare:workers`.

import {
	HISTORY_ACTION_TYPES,
	type HistoryActionType,
	type HistoryEntityType,
	type HistoryEntryWire,
	type UndoableActionType,
} from "@/do/types";
import { formatCents } from "@/lib/format";

export interface HydratedHistoryEntry {
	seq: number;
	id: string;
	actorName: string;
	actionType: HistoryActionType;
	entityType: HistoryEntityType;
	entityId: string;
	label: string;
	detail: string | null;
	revertsSeq: number | null;
	revertedBySeq: number | null;
	canUndo: boolean;
	createdAtMs: number;
}

export function buildNameMap(
	users: ReadonlyArray<{ id: string; name: string }>,
	placeholders: ReadonlyArray<{ id: string; name: string }> = [],
): Map<string, string> {
	const map = new Map<string, string>();
	for (const user of users) map.set(user.id, user.name);
	for (const placeholder of placeholders) map.set(placeholder.id, placeholder.name);
	return map;
}

const HISTORY_ACTION_TYPE_SET: ReadonlySet<string> = new Set(HISTORY_ACTION_TYPES);

function isHistoryActionType(value: string | null): value is HistoryActionType {
	return value !== null && HISTORY_ACTION_TYPE_SET.has(value);
}

function isUndoable(value: string | null): value is UndoableActionType {
	return isHistoryActionType(value) && value !== "undo";
}

function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function plural(count: number, singular: string): string {
	return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

function nameFor(
	nameById: ReadonlyMap<string, string>,
	id: string | null,
	fallback = "Unknown user",
): string {
	if (!id) return fallback;
	return nameById.get(id) ?? fallback;
}

interface FormattedAction {
	label: string;
	detail: string | null;
}

function formatUndoable(
	actionType: UndoableActionType,
	summary: Record<string, unknown>,
	nameById: ReadonlyMap<string, string>,
): FormattedAction {
	switch (actionType) {
		case "group.created": {
			const name = asString(summary.name) ?? "group";
			const memberCount = asNumber(summary.memberCount);
			return {
				label: `created group "${name}"`,
				detail: memberCount !== null ? plural(memberCount, "member") : null,
			};
		}

		case "group.renamed": {
			const name = asString(summary.name) ?? "group";
			const previous =
				asString(summary.previousName) ?? asString(summary.oldName);
			return {
				label: `renamed group to "${name}"`,
				detail: previous !== null ? `${previous} → ${name}` : null,
			};
		}

		case "member.added": {
			const userId = asString(summary.userId);
			return {
				label: `added ${nameFor(nameById, userId)} to group`,
				detail: null,
			};
		}

		case "member.removed": {
			const userId = asString(summary.userId);
			return {
				label: `removed ${nameFor(nameById, userId)} from group`,
				detail: null,
			};
		}

		case "placeholder.created": {
			const name = asString(summary.name) ?? "placeholder";
			return { label: `added placeholder "${name}"`, detail: null };
		}

		case "placeholder.removed": {
			const name = asString(summary.name) ?? "placeholder";
			return { label: `removed placeholder "${name}"`, detail: null };
		}

		case "placeholder.assigned": {
			const name = asString(summary.name) ?? "placeholder";
			const targetUserId = asString(summary.targetUserId);
			const targetName = nameFor(nameById, targetUserId);
			const modified = asNumber(summary.modifiedExpenseCount) ?? 0;
			const deleted = asNumber(summary.deletedSettlementCount) ?? 0;
			const parts: string[] = [];
			if (modified > 0) parts.push(`${plural(modified, "expense")} updated`);
			if (deleted > 0) {
				parts.push(`${plural(deleted, "self-settlement")} removed`);
			}
			return {
				label: `assigned "${name}" to ${targetName}`,
				detail: parts.length > 0 ? parts.join(" · ") : null,
			};
		}

		case "expense.created": {
			const description = asString(summary.description) ?? "untitled";
			const amount = asNumber(summary.amountCents);
			const amountText = amount !== null ? formatCents(amount) : "unknown amount";
			const paidById = asString(summary.paidById);
			const splitCount = asNumber(summary.splitCount);
			const detailParts = [`paid by ${nameFor(nameById, paidById)}`];
			if (splitCount !== null) detailParts.push(plural(splitCount, "split"));
			return {
				label: `added "${description}" (${amountText})`,
				detail: detailParts.join(" · "),
			};
		}

		case "expense.updated": {
			const description = asString(summary.description) ?? "untitled";
			const amount = asNumber(summary.amountCents);
			const amountText = amount !== null ? formatCents(amount) : "unknown amount";
			const paidById = asString(summary.paidById);
			const payerName = nameFor(nameById, paidById);
			const splitCount = asNumber(summary.splitCount);
			const parts: string[] = [];

			const previousDescription = asString(summary.previousDescription);
			if (previousDescription !== null && previousDescription !== description) {
				parts.push(`description: "${previousDescription}" → "${description}"`);
			}
			const previousAmount = asNumber(summary.previousAmountCents);
			if (previousAmount !== null && amount !== null && previousAmount !== amount) {
				parts.push(
					`amount: ${formatCents(previousAmount)} → ${formatCents(amount)}`,
				);
			}
			const previousPaidById = asString(summary.previousPaidById);
			if (previousPaidById !== null && previousPaidById !== paidById) {
				parts.push(
					`payer: ${nameFor(nameById, previousPaidById)} → ${payerName}`,
				);
			}
			const previousSplitCount = asNumber(summary.previousSplitCount);
			if (
				previousSplitCount !== null &&
				splitCount !== null &&
				previousSplitCount !== splitCount
			) {
				parts.push(`splits: ${previousSplitCount} → ${splitCount}`);
			}
			return {
				label: `edited "${description}"`,
				detail:
					parts.length > 0
						? parts.join(" · ")
						: `${amountText} · paid by ${payerName}`,
			};
		}

		case "expense.deleted": {
			const description = asString(summary.description) ?? "untitled";
			const amount = asNumber(summary.amountCents);
			const amountText = amount !== null ? formatCents(amount) : "unknown amount";
			return {
				label: `deleted "${description}" (${amountText})`,
				detail: null,
			};
		}

		case "settlement.created": {
			const amount = asNumber(summary.amountCents);
			const amountText = amount !== null ? formatCents(amount) : "unknown amount";
			const fromId = asString(summary.fromId);
			const toId = asString(summary.toId);
			return {
				label: `recorded settlement (${amountText})`,
				detail:
					fromId && toId
						? `${nameFor(nameById, fromId)} → ${nameFor(nameById, toId)}`
						: null,
			};
		}

		case "settlement.deleted": {
			const amount = asNumber(summary.amountCents);
			const amountText = amount !== null ? formatCents(amount) : "unknown amount";
			const fromId = asString(summary.fromId);
			const toId = asString(summary.toId);
			return {
				label: `deleted settlement (${amountText})`,
				detail:
					fromId && toId
						? `${nameFor(nameById, fromId)} → ${nameFor(nameById, toId)}`
						: null,
			};
		}

		default: {
			const unreachable: never = actionType;
			return { label: String(unreachable), detail: null };
		}
	}
}

function formatAction(
	actionType: HistoryActionType,
	summary: Record<string, unknown>,
	nameById: ReadonlyMap<string, string>,
): FormattedAction {
	if (actionType !== "undo") {
		return formatUndoable(actionType, summary, nameById);
	}

	// An undo entry stores the reverted entry's action type and summary in its
	// own summary. Undoing an undo is a redo, so unwrap the chain to the
	// original action and alternate the prefix based on nesting depth.
	let depth = 0;
	let current = summary;
	let undoneType = asString(current.undoneActionType);
	while (undoneType === "undo") {
		depth += 1;
		current = asRecord(current.undoneSummary);
		undoneType = asString(current.undoneActionType);
	}
	if (!isUndoable(undoneType)) {
		return {
			label: depth % 2 === 1 ? "redid an action" : "undid an action",
			detail: null,
		};
	}
	const original = formatUndoable(
		undoneType,
		asRecord(current.undoneSummary),
		nameById,
	);
	const prefix = depth % 2 === 1 ? "redid" : "undid";
	return { label: `${prefix}: ${original.label}`, detail: original.detail };
}

export function hydrateHistoryEntry(
	entry: HistoryEntryWire,
	nameById: ReadonlyMap<string, string>,
): HydratedHistoryEntry {
	const { label, detail } = formatAction(
		entry.actionType,
		asRecord(entry.summary),
		nameById,
	);
	return {
		seq: entry.seq,
		id: entry.id,
		actorName: nameFor(nameById, entry.actorUserId),
		actionType: entry.actionType,
		entityType: entry.entityType,
		entityId: entry.entityId,
		label,
		detail,
		revertsSeq: entry.revertsSeq,
		revertedBySeq: entry.revertedBySeq,
		canUndo:
			entry.revertedBySeq === null && entry.actionType !== "group.created",
		createdAtMs: entry.createdAt,
	};
}

export function hydrateHistoryEntries(
	entries: readonly HistoryEntryWire[],
	nameById: ReadonlyMap<string, string>,
): HydratedHistoryEntry[] {
	return entries.map((entry) => hydrateHistoryEntry(entry, nameById));
}
