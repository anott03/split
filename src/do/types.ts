// Shared wire types for the GroupLedger Durable Object.
//
// IMPORTANT: this file must never import `cloudflare:workers` (or any other
// Workers-only runtime module) so Next.js client and server code can import
// these types safely.

export const MAX_HISTORY_ENTRIES = 200;

export type DoErrorCode = "NOT_MEMBER" | "NOT_FOUND" | "CONFLICT" | "INVALID";

export type DoResult<T = undefined> =
	| { ok: true; data: T }
	| { ok: false; error: string; code: DoErrorCode };

export class DoError extends Error {
	readonly code: DoErrorCode;

	constructor(code: DoErrorCode, message: string) {
		super(message);
		this.name = "DoError";
		this.code = code;
	}
}

export interface DoGroupMeta {
	groupId: string;
	name: string;
	createdByUserId: string;
	nextRevision: number;
	version: number;
	createdAt: number;
	updatedAt: number;
}

export interface DoMember {
	userId: string;
	status: "active" | "removed";
	version: number;
	joinedAt: number;
	removedAt: number | null;
}

export interface DoPlaceholder {
	id: string;
	name: string;
	status: "active" | "removed" | "assigned";
	assignedToUserId: string | null;
	version: number;
	createdAt: number;
	updatedAt: number;
}

export interface DoExpenseSplit {
	id: string;
	participantId: string;
	amountCents: number;
}

export interface ExpenseSplitDiff {
	participantId: string;
	previousCents: number | null;
	nextCents: number | null;
}

export interface DoExpense {
	id: string;
	kind: "expense" | "settlement";
	description: string;
	amountCents: number;
	paidById: string;
	version: number;
	createdAt: number;
	updatedAt: number;
	splits: DoExpenseSplit[];
}

export const HISTORY_ACTION_TYPES = [
	"group.created",
	"group.renamed",
	"member.added",
	"member.removed",
	"placeholder.created",
	"placeholder.removed",
	"placeholder.assigned",
	"expense.created",
	"expense.updated",
	"expense.deleted",
	"settlement.created",
	"settlement.deleted",
	"undo",
] as const;

export type HistoryActionType = (typeof HISTORY_ACTION_TYPES)[number];

export const HISTORY_ENTITY_TYPES = [
	"group",
	"member",
	"placeholder",
	"expense",
	"settlement",
] as const;

export type HistoryEntityType = (typeof HISTORY_ENTITY_TYPES)[number];

export type UndoableActionType = Exclude<HistoryActionType, "undo">;

export interface HistoryEntryWire {
	seq: number;
	id: string;
	actorUserId: string;
	actionType: HistoryActionType;
	entityType: HistoryEntityType;
	entityId: string;
	summary: Record<string, unknown>;
	revertsSeq: number | null;
	revertedBySeq: number | null;
	createdAt: number;
}

export interface GroupSnapshotWire {
	meta: DoGroupMeta;
	activeMemberIds: string[];
	placeholders: DoPlaceholder[];
	expenses: DoExpense[];
	referencedRealUserIds: string[];
	history: HistoryEntryWire[];
	hasMoreHistory: boolean;
}

export interface GroupExportWire {
	groupName: string;
	expenses: DoExpense[];
	placeholders: DoPlaceholder[];
	referencedRealUserIds: string[];
}

export interface GroupSummaryWire {
	id: string;
	name: string;
}

export type GroupTransactionsCursor = Pick<DoExpense, "createdAt" | "id">;

export interface GroupTransactionsWire {
	transactions: Pick<DoExpense, "id" | "kind" | "description" | "amountCents" | "createdAt" | "paidById">[];
	nextBefore: GroupTransactionsCursor | null;
	placeholders: Pick<DoPlaceholder, "id" | "name">[];
}

export interface MutationReceipt {
	historyEntryId: string;
	seq: number;
}

export interface ExpenseMutationReceipt extends MutationReceipt {
	expenseId: string;
}

export interface PlaceholderMutationReceipt extends MutationReceipt {
	placeholderId: string;
}

export interface UndoReceipt extends MutationReceipt {
	undoneSeq: number;
	undoneActionType: HistoryActionType;
}

// ---------------------------------------------------------------------------
// Typed payloads stored in `action_history.before_json` / `after_json`.
//
// Each payload describes the state of the affected entities at a point in
// time. A `null` payload means the affected entity did not exist at that
// point (e.g. before a create or after a delete).
//
// Undo entries (`actionType: "undo"`) store the target action's payload shapes
// in `before_json` (state before the undo) and `after_json` (state after the
// undo), so undoing an undo entry (redo) uses the same conflict-safe logic.
// ---------------------------------------------------------------------------

export interface GroupCreatedSnapshot {
	kind: "group.created";
	meta: DoGroupMeta;
}

export interface GroupRenamedSnapshot {
	kind: "group.renamed";
	name: string;
	version: number;
}

export interface MemberAddedSnapshot {
	kind: "member.added";
	member: DoMember | null;
}

export interface MemberRemovedSnapshot {
	kind: "member.removed";
	member: DoMember;
}

export interface PlaceholderCreatedSnapshot {
	kind: "placeholder.created";
	placeholder: DoPlaceholder;
}

export interface PlaceholderRemovedSnapshot {
	kind: "placeholder.removed";
	placeholder: DoPlaceholder;
}

export interface PlaceholderAssignedSnapshot {
	kind: "placeholder.assigned";
	placeholder: DoPlaceholder;
	targetUserId: string;
	targetMember: DoMember | null;
	targetWasAlreadyMember: boolean;
	addedMember: boolean;
	/**
	 * Full snapshots of expenses touched by the merge. In the active-state
	 * payload these are pre-merge snapshots; in the assigned-state payload
	 * these are post-merge snapshots.
	 */
	affectedExpenses: DoExpense[];
	/**
	 * Self-settlements that exist in the active state and are deleted by the
	 * merge. Listed in the active-state payload; empty in the assigned-state
	 * payload.
	 */
	deletedSettlements: DoExpense[];
}

export interface ExpenseCreatedSnapshot {
	kind: "expense.created";
	expense: DoExpense;
}

export interface ExpenseUpdatedSnapshot {
	kind: "expense.updated";
	expense: DoExpense;
}

export interface ExpenseDeletedSnapshot {
	kind: "expense.deleted";
	expense: DoExpense;
}

export interface SettlementCreatedSnapshot {
	kind: "settlement.created";
	expense: DoExpense;
}

export interface SettlementDeletedSnapshot {
	kind: "settlement.deleted";
	expense: DoExpense;
}

export type HistorySnapshotPayload =
	| GroupCreatedSnapshot
	| GroupRenamedSnapshot
	| MemberAddedSnapshot
	| MemberRemovedSnapshot
	| PlaceholderCreatedSnapshot
	| PlaceholderRemovedSnapshot
	| PlaceholderAssignedSnapshot
	| ExpenseCreatedSnapshot
	| ExpenseUpdatedSnapshot
	| ExpenseDeletedSnapshot
	| SettlementCreatedSnapshot
	| SettlementDeletedSnapshot;

export type HistorySnapshotPayloadKind = HistorySnapshotPayload["kind"];
