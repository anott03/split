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

export type HistoryEntryKind = "action" | "undo" | "redo";
export type HistoryNextAction = "undo" | "redo";

export interface HistoryDateChange {
	previousMs: number;
	nextMs: number;
}

export interface HydratedHistoryEntry {
	seq: number;
	id: string;
	actorName: string;
	actionType: HistoryActionType;
	entityType: HistoryEntityType;
	entityId: string;
	label: string;
	detail: string | null;
	dateChange: HistoryDateChange | null;
	revertsSeq: number | null;
	revertedBySeq: number | null;
	canUndo: boolean;
	createdAtMs: number;
	entryKind: HistoryEntryKind;
	nextAction: HistoryNextAction;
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
	dateChange?: HistoryDateChange | null;
}

/**
 * Formats an expense transaction date change in the caller's local timezone,
 * matching the expense dialog's local date/time pickers.
 */
export function formatHistoryDateChange(change: HistoryDateChange): string {
	const prev = new Date(change.previousMs);
	const next = new Date(change.nextMs);
	const prevDate = prev.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
	const nextDate = next.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
	if (prevDate !== nextDate) {
		return `date: ${prevDate} → ${nextDate}`;
	}
	const prevTime = prev.toLocaleTimeString("en-US", {
		hour: "numeric",
		minute: "2-digit",
	});
	const nextTime = next.toLocaleTimeString("en-US", {
		hour: "numeric",
		minute: "2-digit",
	});
	return `date: ${prevDate} ${prevTime} → ${nextTime}`;
}

interface SplitChange {
	participantId: string;
	previousCents: number | null;
	nextCents: number | null;
}

function asNullableCents(value: unknown): number | null | undefined {
	if (value === null) return null;
	return asNumber(value) ?? undefined;
}

function parseSplitChanges(value: unknown): SplitChange[] {
	if (!Array.isArray(value)) return [];
	const changes: SplitChange[] = [];
	for (const item of value) {
		const record = asRecord(item);
		const participantId = asString(record.participantId);
		const previousCents = asNullableCents(record.previousCents);
		const nextCents = asNullableCents(record.nextCents);
		if (participantId === null) continue;
		if (previousCents === undefined || nextCents === undefined) continue;
		if (previousCents === nextCents) continue;
		changes.push({ participantId, previousCents, nextCents });
	}
	return changes;
}

function formatSplitChanges(
	changes: readonly SplitChange[],
	nameById: ReadonlyMap<string, string>,
): string {
	const formatted = changes.map((change) => {
		const name = nameFor(nameById, change.participantId);
		const { previousCents, nextCents } = change;
		if (previousCents === null && nextCents !== null) {
			return `${name} added (${formatCents(nextCents)})`;
		}
		if (previousCents !== null && nextCents === null) {
			return `${name} removed (${formatCents(previousCents)})`;
		}
		if (previousCents !== null && nextCents !== null) {
			return `${name} ${formatCents(previousCents)} → ${formatCents(nextCents)}`;
		}
		return name;
	});
	const shown = formatted.slice(0, 4);
	const rest = formatted.length - shown.length;
	return `splits: ${shown.join(", ")}${rest > 0 ? ` +${rest} more` : ""}`;
}

/**
 * Number of nested undo entries in an undo chain. A normal action returns 0;
 * an undo of a normal action returns 0; an undo of an undo returns 1; etc.
 */
function undoChainDepth(summary: Record<string, unknown>): number {
	let depth = 0;
	let current = summary;
	let undoneType = asString(current.undoneActionType);
	while (undoneType === "undo") {
		depth += 1;
		current = asRecord(current.undoneSummary);
		undoneType = asString(current.undoneActionType);
	}
	return depth;
}

function entryKindFor(
	actionType: HistoryActionType,
	summary: Record<string, unknown>,
): HistoryEntryKind {
	if (actionType !== "undo") return "action";
	return undoChainDepth(summary) % 2 === 0 ? "undo" : "redo";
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
			const previousDateMs = asNumber(summary.previousTransactionDateMs);
			const dateMs = asNumber(summary.transactionDateMs);
			const dateChange: HistoryDateChange | null =
				previousDateMs !== null &&
				dateMs !== null &&
				previousDateMs !== dateMs
					? { previousMs: previousDateMs, nextMs: dateMs }
					: null;
			const previousPaidById = asString(summary.previousPaidById);
			if (previousPaidById !== null && previousPaidById !== paidById) {
				parts.push(
					`payer: ${nameFor(nameById, previousPaidById)} → ${payerName}`,
				);
			}
			const splitChanges = parseSplitChanges(summary.splitChanges);
			if (splitChanges.length > 0) {
				parts.push(formatSplitChanges(splitChanges, nameById));
			} else {
				const previousSplitCount = asNumber(summary.previousSplitCount);
				if (
					previousSplitCount !== null &&
					splitCount !== null &&
					previousSplitCount !== splitCount
				) {
					parts.push(`splits: ${previousSplitCount} → ${splitCount}`);
				}
			}
			return {
				label: `edited "${description}"`,
				detail:
					parts.length > 0
						? parts.join(" · ")
						: dateChange
							? null
							: `${amountText} · paid by ${payerName}`,
				dateChange,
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
	return {
		label: `${prefix}: ${original.label}`,
		detail: original.detail,
		dateChange: original.dateChange ?? null,
	};
}

export function hydrateHistoryEntry(
	entry: HistoryEntryWire,
	nameById: ReadonlyMap<string, string>,
): HydratedHistoryEntry {
	const summary = asRecord(entry.summary);
	const { label, detail, dateChange = null } = formatAction(
		entry.actionType,
		summary,
		nameById,
	);
	const entryKind = entryKindFor(entry.actionType, summary);
	return {
		seq: entry.seq,
		id: entry.id,
		actorName: nameFor(nameById, entry.actorUserId),
		actionType: entry.actionType,
		entityType: entry.entityType,
		entityId: entry.entityId,
		label,
		detail,
		dateChange,
		revertsSeq: entry.revertsSeq,
		revertedBySeq: entry.revertedBySeq,
		canUndo:
			entry.revertedBySeq === null && entry.actionType !== "group.created",
		createdAtMs: entry.createdAt,
		entryKind,
		nextAction: entryKind === "undo" ? "redo" : "undo",
	};
}

export function hydrateHistoryEntries(
	entries: readonly HistoryEntryWire[],
	nameById: ReadonlyMap<string, string>,
): HydratedHistoryEntry[] {
	return entries.map((entry) => hydrateHistoryEntry(entry, nameById));
}
