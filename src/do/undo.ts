import { asc, desc, eq, lt } from "drizzle-orm";
import {
	actionHistory,
	expense,
	expenseSplit,
	groupMeta,
	member,
	placeholder,
	type ActionHistoryRow,
	type DoExecutor,
	type ExpenseRow,
	type ExpenseSplitRow,
	type GroupMetaRow,
	type MemberRow,
	type PlaceholderRow,
} from "./schema";
import {
	DoError,
	MAX_HISTORY_ENTRIES,
	type DoExpense,
	type DoExpenseSplit,
	type DoGroupMeta,
	type DoMember,
	type DoPlaceholder,
	type HistoryActionType,
	type HistoryEntityType,
	type HistorySnapshotPayload,
	type MemberAddedSnapshot,
	type MutationReceipt,
	type PlaceholderAssignedSnapshot,
	type PlaceholderCreatedSnapshot,
	type PlaceholderRemovedSnapshot,
	type UndoReceipt,
} from "./types";

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------

export function rowToDoMeta(row: GroupMetaRow): DoGroupMeta {
	return {
		groupId: row.groupId,
		name: row.name,
		createdByUserId: row.createdByUserId,
		nextRevision: row.nextRevision,
		version: row.version,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export function rowToDoMember(row: MemberRow): DoMember {
	return {
		userId: row.userId,
		status: row.status,
		version: row.version,
		joinedAt: row.joinedAt,
		removedAt: row.removedAt,
	};
}

export function rowToDoPlaceholder(row: PlaceholderRow): DoPlaceholder {
	return {
		id: row.id,
		name: row.name,
		status: row.status,
		assignedToUserId: row.assignedToUserId,
		version: row.version,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export function rowToDoExpense(
	row: ExpenseRow,
	splits: ExpenseSplitRow[],
): DoExpense {
	return {
		id: row.id,
		kind: row.kind,
		description: row.description,
		amountCents: row.amountCents,
		paidById: row.paidById,
		version: row.version,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		splits: splits.map((split) => ({
			id: split.id,
			participantId: split.participantId,
			amountCents: split.amountCents,
		})),
	};
}

export function getExpenseWithSplits(
	db: DoExecutor,
	expenseId: string,
): DoExpense | null {
	const row = db
		.select()
		.from(expense)
		.where(eq(expense.id, expenseId))
		.get();
	if (!row) return null;
	const splits = db
		.select()
		.from(expenseSplit)
		.where(eq(expenseSplit.expenseId, expenseId))
		.orderBy(asc(expenseSplit.participantId), asc(expenseSplit.id))
		.all();
	return rowToDoExpense(row, splits);
}

export function getAllExpensesWithSplits(db: DoExecutor): DoExpense[] {
	const rows = db
		.select()
		.from(expense)
		.orderBy(desc(expense.createdAt), asc(expense.id))
		.all();
	const splitRows = db
		.select()
		.from(expenseSplit)
		.orderBy(asc(expenseSplit.participantId), asc(expenseSplit.id))
		.all();
	const splitsByExpense = new Map<string, ExpenseSplitRow[]>();
	for (const split of splitRows) {
		const list = splitsByExpense.get(split.expenseId);
		if (list) list.push(split);
		else splitsByExpense.set(split.expenseId, [split]);
	}
	return rows.map((row) =>
		rowToDoExpense(row, splitsByExpense.get(row.id) ?? []),
	);
}

export function getMemberRow(
	db: DoExecutor,
	userId: string,
): MemberRow | undefined {
	return db
		.select()
		.from(member)
		.where(eq(member.userId, userId))
		.get();
}

export function countActiveMembers(db: DoExecutor): number {
	return db
		.select({ userId: member.userId })
		.from(member)
		.where(eq(member.status, "active"))
		.all().length;
}

export function requireActiveMember(db: DoExecutor, userId: string): void {
	const row = getMemberRow(db, userId);
	if (!row || row.status !== "active") {
		throw new DoError("NOT_MEMBER", "You are not a member of this group");
	}
}

export function requireActiveParticipant(db: DoExecutor, userId: string): void {
	const memberRow = getMemberRow(db, userId);
	if (memberRow?.status === "active") return;
	const placeholderRow = db
		.select({ status: placeholder.status })
		.from(placeholder)
		.where(eq(placeholder.id, userId))
		.get();
	if (placeholderRow?.status === "active") return;
	throw new DoError(
		"INVALID",
		"Payer and participants must all be active members of the group",
	);
}

export function placeholderIsReferenced(
	db: DoExecutor,
	placeholderId: string,
): boolean {
	const paid = db
		.select({ id: expense.id })
		.from(expense)
		.where(eq(expense.paidById, placeholderId))
		.limit(1)
		.get();
	if (paid) return true;
	const split = db
		.select({ id: expenseSplit.id })
		.from(expenseSplit)
		.where(eq(expenseSplit.participantId, placeholderId))
		.limit(1)
		.get();
	return split !== undefined;
}

function assertPlaceholdersActiveForExpense(
	db: DoExecutor,
	target: DoExpense,
): void {
	const ids = new Set<string>([target.paidById]);
	for (const split of target.splits) ids.add(split.participantId);
	for (const id of ids) {
		const row = db
			.select({ status: placeholder.status })
			.from(placeholder)
			.where(eq(placeholder.id, id))
			.get();
		if (row && row.status !== "active") {
			throw new DoError(
				"CONFLICT",
				"A placeholder referenced by this transaction is no longer active",
			);
		}
	}
}

// Each split insert binds 4 SQL variables; stay well below Cloudflare D1's
// 100-bound-variable limit per statement.
const SPLIT_INSERT_CHUNK_SIZE = 20;

export function insertExpenseWithSplits(
	db: DoExecutor,
	target: DoExpense,
): void {
	db.insert(expense)
		.values({
			id: target.id,
			kind: target.kind,
			description: target.description,
			amountCents: target.amountCents,
			paidById: target.paidById,
			version: target.version,
			createdAt: target.createdAt,
			updatedAt: target.updatedAt,
		})
		.run();
	for (
		let start = 0;
		start < target.splits.length;
		start += SPLIT_INSERT_CHUNK_SIZE
	) {
		const chunk = target.splits.slice(start, start + SPLIT_INSERT_CHUNK_SIZE);
		db.insert(expenseSplit)
			.values(
				chunk.map((split) => ({
					id: split.id,
					expenseId: target.id,
					participantId: split.participantId,
					amountCents: split.amountCents,
				})),
			)
			.run();
	}
}

export function replaceExpenseSplits(
	db: DoExecutor,
	expenseId: string,
	splits: DoExpenseSplit[],
): void {
	db.delete(expenseSplit).where(eq(expenseSplit.expenseId, expenseId)).run();
	for (
		let start = 0;
		start < splits.length;
		start += SPLIT_INSERT_CHUNK_SIZE
	) {
		const chunk = splits.slice(start, start + SPLIT_INSERT_CHUNK_SIZE);
		db.insert(expenseSplit)
			.values(
				chunk.map((split) => ({
					id: split.id,
					expenseId,
					participantId: split.participantId,
					amountCents: split.amountCents,
				})),
			)
			.run();
	}
}

export function deleteExpenseWithSplits(
	db: DoExecutor,
	expenseId: string,
): void {
	db.delete(expenseSplit).where(eq(expenseSplit.expenseId, expenseId)).run();
	db.delete(expense).where(eq(expense.id, expenseId)).run();
}

// ---------------------------------------------------------------------------
// History helpers
// ---------------------------------------------------------------------------

export interface AppendHistoryInput {
	actorUserId: string;
	actionType: HistoryActionType;
	entityType: HistoryEntityType;
	entityId: string;
	summary: Record<string, unknown>;
	before: HistorySnapshotPayload | null;
	after: HistorySnapshotPayload | null;
	revertsSeq?: number | null;
	createdAt?: number;
	/** Set false when the caller needs to update related rows before pruning. */
	prune?: boolean;
}

export function appendHistory(
	db: DoExecutor,
	input: AppendHistoryInput,
): MutationReceipt {
	const id = crypto.randomUUID();
	const createdAt = input.createdAt ?? Date.now();
	db.insert(actionHistory)
		.values({
			id,
			actorUserId: input.actorUserId,
			actionType: input.actionType,
			entityType: input.entityType,
			entityId: input.entityId,
			summaryJson: JSON.stringify(input.summary),
			beforeJson: input.before === null ? null : JSON.stringify(input.before),
			afterJson: input.after === null ? null : JSON.stringify(input.after),
			revertsSeq: input.revertsSeq ?? null,
			revertedBySeq: null,
			createdAt,
		})
		.run();
	const row = db
		.select({ seq: actionHistory.seq })
		.from(actionHistory)
		.where(eq(actionHistory.id, id))
		.get();
	if (!row) throw new Error("Failed to append action history entry");
	if (input.prune !== false) {
		pruneHistory(db);
	}
	return { historyEntryId: id, seq: row.seq };
}

export function pruneHistory(db: DoExecutor): void {
	const rows = db
		.select({ seq: actionHistory.seq })
		.from(actionHistory)
		.orderBy(desc(actionHistory.seq))
		.limit(MAX_HISTORY_ENTRIES + 1)
		.all();
	if (rows.length <= MAX_HISTORY_ENTRIES) return;
	const cutoff = rows[MAX_HISTORY_ENTRIES - 1]?.seq;
	if (cutoff === undefined) return;
	db.delete(actionHistory).where(lt(actionHistory.seq, cutoff)).run();
}

export function bumpDirectoryVersion(db: DoExecutor, now: number): void {
	const meta = db
		.select()
		.from(groupMeta)
		.where(eq(groupMeta.id, 1))
		.get();
	if (!meta) throw new DoError("NOT_FOUND", "Group not found");
	db.update(groupMeta)
		.set({
			directoryVersion: meta.directoryVersion + 1,
			updatedAt: now,
		})
		.where(eq(groupMeta.id, 1))
		.run();
}

/**
 * Allocates a fresh, monotonically increasing logical revision shared across
 * all entity kinds in the group. Every forward mutation stamps the revision
 * onto the entities it creates or modifies; undo/redo restores exact
 * revisions from history snapshots.
 */
export function allocateRevision(db: DoExecutor): number {
	const meta = db
		.select({ nextRevision: groupMeta.nextRevision })
		.from(groupMeta)
		.where(eq(groupMeta.id, 1))
		.get();
	if (!meta) throw new DoError("NOT_FOUND", "Group not found");
	const revision = meta.nextRevision;
	db.update(groupMeta)
		.set({ nextRevision: revision + 1 })
		.where(eq(groupMeta.id, 1))
		.run();
	return revision;
}

// ---------------------------------------------------------------------------
// Placeholder merge
// ---------------------------------------------------------------------------

export interface PlaceholderMergeResult {
	modifiedBefore: DoExpense[];
	modifiedAfter: DoExpense[];
	deletedSettlements: DoExpense[];
}

/**
 * Merges placeholderId's splits and payments into targetUserId, deletes
 * resulting self-settlements, and bumps versions of modified expenses.
 */
export function applyPlaceholderMerge(
	db: DoExecutor,
	placeholderId: string,
	targetUserId: string,
	now: number,
	versionForExpense: (expenseId: string) => number,
): PlaceholderMergeResult {
	const allExpenses = getAllExpensesWithSplits(db);
	const modifiedBefore: DoExpense[] = [];
	const modifiedAfter: DoExpense[] = [];
	const deletedSettlements: DoExpense[] = [];

	for (const current of allExpenses) {
		const payerChanges = current.paidById === placeholderId;
		const placeholderSplit = current.splits.find(
			(split) => split.participantId === placeholderId,
		);
		const targetSplit = current.splits.find(
			(split) => split.participantId === targetUserId,
		);
		const hasSplitChanges = placeholderSplit !== undefined;
		if (!payerChanges && !hasSplitChanges) continue;

		let nextSplits: DoExpenseSplit[] = current.splits.map((split) => ({
			...split,
		}));
		if (placeholderSplit) {
			if (targetSplit) {
				nextSplits = nextSplits
					.filter((split) => split.id !== placeholderSplit.id)
					.map((split) =>
						split.id === targetSplit.id
							? {
									...split,
									amountCents:
										split.amountCents + placeholderSplit.amountCents,
								}
							: split,
					);
			} else {
				nextSplits = nextSplits.map((split) =>
					split.id === placeholderSplit.id
						? { ...split, participantId: targetUserId }
						: split,
				);
			}
		}

		const nextPaidById = payerChanges ? targetUserId : current.paidById;
		const isSelfSettlement =
			current.kind === "settlement" &&
			nextPaidById === targetUserId &&
			nextSplits.some((split) => split.participantId === targetUserId);

		if (isSelfSettlement) {
			deletedSettlements.push(current);
			deleteExpenseWithSplits(db, current.id);
			continue;
		}

		modifiedBefore.push(current);
		if (hasSplitChanges) {
			replaceExpenseSplits(db, current.id, nextSplits);
		}
		const nextVersion = versionForExpense(current.id);
		db.update(expense)
			.set({
				paidById: nextPaidById,
				version: nextVersion,
				updatedAt: now,
			})
			.where(eq(expense.id, current.id))
			.run();
		modifiedAfter.push({
			...current,
			paidById: nextPaidById,
			version: nextVersion,
			updatedAt: now,
			splits: nextSplits,
		});
	}

	return { modifiedBefore, modifiedAfter, deletedSettlements };
}

// ---------------------------------------------------------------------------
// Undo / redo
// ---------------------------------------------------------------------------

export interface RunUndoInput {
	actorUserId: string;
	historyEntryId: string;
}

export interface RunUndoOutcome {
	receipt: UndoReceipt;
	directoryChanged: boolean;
}

function corruptSnapshot(): never {
	throw new DoError("INVALID", "History entry snapshot is corrupt");
}

function parseSnapshot(json: string | null): HistorySnapshotPayload | null {
	if (json === null) return null;
	try {
		const parsed: unknown = JSON.parse(json);
		if (
			!parsed ||
			typeof parsed !== "object" ||
			typeof (parsed as { kind?: unknown }).kind !== "string"
		) {
			corruptSnapshot();
		}
		return parsed as HistorySnapshotPayload;
	} catch (error) {
		if (error instanceof DoError) throw error;
		return corruptSnapshot();
	}
}

function makeExpenseSnapshot(
	kind:
		| "expense.created"
		| "expense.updated"
		| "expense.deleted"
		| "settlement.created"
		| "settlement.deleted",
	target: DoExpense,
): HistorySnapshotPayload {
	switch (kind) {
		case "expense.created":
			return { kind, expense: target };
		case "expense.updated":
			return { kind, expense: target };
		case "expense.deleted":
			return { kind, expense: target };
		case "settlement.created":
			return { kind, expense: target };
		case "settlement.deleted":
			return { kind, expense: target };
	}
}

function sameIdSet(
	left: readonly DoExpense[],
	right: readonly DoExpense[],
): boolean {
	if (left.length !== right.length) return false;
	const ids = new Set(left.map((item) => item.id));
	for (const item of right) {
		if (!ids.has(item.id)) return false;
	}
	return true;
}

function memberStateMatches(
	expected: DoMember | null,
	current: MemberRow | undefined,
): boolean {
	if (expected === null) {
		return current === undefined || current.status !== "active";
	}
	return (
		current !== undefined &&
		current.userId === expected.userId &&
		current.status === expected.status &&
		current.version === expected.version
	);
}

export function runUndo(db: DoExecutor, input: RunUndoInput): RunUndoOutcome {
	const target = db
		.select()
		.from(actionHistory)
		.where(eq(actionHistory.id, input.historyEntryId))
		.get();
	if (!target) throw new DoError("NOT_FOUND", "History entry not found");
	if (target.revertedBySeq !== null) {
		throw new DoError("CONFLICT", "This action has already been undone");
	}
	if (target.actionType === "group.created") {
		throw new DoError("CONFLICT", "Group creation cannot be undone");
	}

	const from = parseSnapshot(target.afterJson);
	const to = parseSnapshot(target.beforeJson);
	const kind = from?.kind ?? to?.kind;
	if (!kind) corruptSnapshot();
	if (from && to && from.kind !== to.kind) corruptSnapshot();
	if (kind === "group.created") {
		throw new DoError("CONFLICT", "Group creation cannot be undone");
	}

	const now = Date.now();
	let after: HistorySnapshotPayload | null = null;
	let directoryChanged = false;

	switch (kind) {
		case "group.renamed": {
			if (
				!from ||
				!to ||
				from.kind !== "group.renamed" ||
				to.kind !== "group.renamed"
			) {
				corruptSnapshot();
			}
			const meta = db
				.select()
				.from(groupMeta)
				.where(eq(groupMeta.id, 1))
				.get();
			if (!meta) throw new DoError("NOT_FOUND", "Group not found");
			if (meta.name !== from.name || meta.version !== from.version) {
				throw new DoError(
					"CONFLICT",
					"The group name has changed since this action",
				);
			}
			db.update(groupMeta)
				.set({ name: to.name, version: to.version })
				.where(eq(groupMeta.id, 1))
				.run();
			after = {
				kind: "group.renamed",
				name: to.name,
				version: to.version,
			};
			directoryChanged = true;
			break;
		}

		case "member.added": {
			if (from && from.kind !== "member.added") corruptSnapshot();
			if (to && to.kind !== "member.added") corruptSnapshot();
			if (!from && !to) corruptSnapshot();
			const fromPayload = from as MemberAddedSnapshot | null;
			const toPayload = to as MemberAddedSnapshot | null;
			const userId =
				fromPayload?.member?.userId ?? toPayload?.member?.userId;
			if (!userId) corruptSnapshot();
			const current = getMemberRow(db, userId);

			if (fromPayload === null || fromPayload.member === null) {
				if (current && current.status === "active") {
					throw new DoError(
						"CONFLICT",
						"Member is already active",
					);
				}
			} else {
				if (!current) {
					throw new DoError("CONFLICT", "Member no longer exists");
				}
				if (current.status !== fromPayload.member.status) {
					throw new DoError(
						"CONFLICT",
						"Member status has changed since this action",
					);
				}
				if (current.version !== fromPayload.member.version) {
					throw new DoError(
						"CONFLICT",
						"Member has changed since this action",
					);
				}
			}

			const targetMember = toPayload?.member ?? null;
			const targetActive =
				targetMember !== null && targetMember.status === "active";
			if (targetActive && targetMember) {
				const activeSnapshot = targetMember;
				if (current) {
					db.update(member)
						.set({
							status: "active",
							joinedAt: activeSnapshot.joinedAt,
							removedAt: null,
							version: activeSnapshot.version,
						})
						.where(eq(member.userId, userId))
						.run();
				} else {
					db.insert(member)
						.values({
							userId,
							status: "active",
							joinedAt: activeSnapshot.joinedAt,
							removedAt: null,
							version: activeSnapshot.version,
						})
						.run();
				}
			} else {
				if (!current || current.status !== "active") {
					throw new DoError("CONFLICT", "Member is not active");
				}
				if (countActiveMembers(db) <= 1) {
					throw new DoError(
						"CONFLICT",
						"Cannot remove the last member of the group",
					);
				}
				const priorRemoved =
					targetMember && targetMember.status === "removed"
						? targetMember
						: null;
				db.update(member)
					.set({
						status: "removed",
						joinedAt: priorRemoved
							? priorRemoved.joinedAt
							: current.joinedAt,
						removedAt: priorRemoved
							? priorRemoved.removedAt
							: now,
						version: priorRemoved ? priorRemoved.version : 0,
					})
					.where(eq(member.userId, userId))
					.run();
			}
			const updated = getMemberRow(db, userId);
			if (!updated) throw new Error("Failed to update member");
			after = { kind: "member.added", member: rowToDoMember(updated) };
			directoryChanged = true;
			break;
		}

		case "member.removed": {
			if (
				!from ||
				!to ||
				from.kind !== "member.removed" ||
				to.kind !== "member.removed"
			) {
				corruptSnapshot();
			}
			if (from.member.userId !== to.member.userId) corruptSnapshot();
			if (from.member.status === to.member.status) corruptSnapshot();
			const userId = to.member.userId;
			const current = getMemberRow(db, userId);
			if (!current) throw new DoError("NOT_FOUND", "Member not found");
			if (current.status !== from.member.status) {
				throw new DoError(
					"CONFLICT",
					"Member status has changed since this action",
				);
			}
			if (current.version !== from.member.version) {
				throw new DoError(
					"CONFLICT",
					"Member has changed since this action",
				);
			}
			if (to.member.status === "active") {
				db.update(member)
					.set({
						status: "active",
						joinedAt: to.member.joinedAt,
						removedAt: null,
						version: to.member.version,
					})
					.where(eq(member.userId, userId))
					.run();
			} else {
				if (countActiveMembers(db) <= 1) {
					throw new DoError(
						"CONFLICT",
						"Cannot remove the last member of the group",
					);
				}
				db.update(member)
					.set({
						status: "removed",
						joinedAt: to.member.joinedAt,
						removedAt: to.member.removedAt ?? now,
						version: to.member.version,
					})
					.where(eq(member.userId, userId))
					.run();
			}
			const updated = getMemberRow(db, userId);
			if (!updated) throw new Error("Failed to update member");
			after = { kind: "member.removed", member: rowToDoMember(updated) };
			directoryChanged = true;
			break;
		}

		case "placeholder.created":
		case "placeholder.removed": {
			if (from && from.kind !== kind) corruptSnapshot();
			if (to && to.kind !== kind) corruptSnapshot();
			const base = from ?? to;
			if (!base) corruptSnapshot();
			const placeholderId = base.placeholder.id;
			if (to && to.placeholder.id !== placeholderId) corruptSnapshot();
			if (from && from.placeholder.id !== placeholderId) {
				corruptSnapshot();
			}
			const current = db
				.select()
				.from(placeholder)
				.where(eq(placeholder.id, placeholderId))
				.get();
			if (!current) {
				throw new DoError("NOT_FOUND", "Placeholder not found");
			}
			if (from === null) {
				if (current.status !== "removed") {
					throw new DoError(
						"CONFLICT",
						"Placeholder status has changed since this action",
					);
				}
			} else {
				if (current.status !== from.placeholder.status) {
					throw new DoError(
						"CONFLICT",
						"Placeholder status has changed since this action",
					);
				}
				if (current.version !== from.placeholder.version) {
					throw new DoError(
						"CONFLICT",
						"Placeholder has changed since this action",
					);
				}
			}

			const desiredStatus: "active" | "removed" =
				to === null
					? "removed"
					: to.placeholder.status === "active"
						? "active"
						: "removed";
			const desiredVersion = to === null ? 0 : to.placeholder.version;

			if (desiredStatus === "active") {
				if (current.status !== "removed") {
					throw new DoError("CONFLICT", "Placeholder is not removed");
				}
				db.update(placeholder)
					.set({
						status: "active",
						assignedToUserId: null,
						updatedAt: now,
						version: desiredVersion,
					})
					.where(eq(placeholder.id, placeholderId))
					.run();
			} else {
				if (current.status !== "active") {
					throw new DoError("CONFLICT", "Placeholder is not active");
				}
				if (placeholderIsReferenced(db, placeholderId)) {
					throw new DoError(
						"CONFLICT",
						"This person is part of existing transactions. Assign them to a user instead.",
					);
				}
				db.update(placeholder)
					.set({
						status: "removed",
						updatedAt: now,
						version: desiredVersion,
					})
					.where(eq(placeholder.id, placeholderId))
					.run();
			}
			const updated = db
				.select()
				.from(placeholder)
				.where(eq(placeholder.id, placeholderId))
				.get();
			if (!updated) throw new Error("Failed to update placeholder");
			after =
				kind === "placeholder.created"
					? ({
							kind,
							placeholder: rowToDoPlaceholder(updated),
						} satisfies PlaceholderCreatedSnapshot)
					: ({
							kind,
							placeholder: rowToDoPlaceholder(updated),
						} satisfies PlaceholderRemovedSnapshot);
			directoryChanged = false;
			break;
		}

		case "placeholder.assigned": {
			if (
				!from ||
				!to ||
				from.kind !== "placeholder.assigned" ||
				to.kind !== "placeholder.assigned"
			) {
				corruptSnapshot();
			}
			const fromPayload: PlaceholderAssignedSnapshot = from;
			const toPayload: PlaceholderAssignedSnapshot = to;
			const placeholderId = fromPayload.placeholder.id;
			const targetUserId = fromPayload.targetUserId;
			if (
				toPayload.placeholder.id !== placeholderId ||
				toPayload.targetUserId !== targetUserId
			) {
				corruptSnapshot();
			}
			if (fromPayload.placeholder.status === toPayload.placeholder.status) {
				corruptSnapshot();
			}

			const currentPlaceholder = db
				.select()
				.from(placeholder)
				.where(eq(placeholder.id, placeholderId))
				.get();
			if (!currentPlaceholder) {
				throw new DoError("NOT_FOUND", "Placeholder not found");
			}
			if (
				currentPlaceholder.status !== fromPayload.placeholder.status ||
				currentPlaceholder.assignedToUserId !==
					fromPayload.placeholder.assignedToUserId ||
				currentPlaceholder.version !== fromPayload.placeholder.version
			) {
				throw new DoError(
					"CONFLICT",
					"Placeholder status has changed since this action",
				);
			}

			const currentTarget = getMemberRow(db, targetUserId);
			if (!memberStateMatches(fromPayload.targetMember, currentTarget)) {
				throw new DoError(
					"CONFLICT",
					"Group membership has changed since this action",
				);
			}

			for (const snapshot of fromPayload.affectedExpenses) {
				const currentExpense = getExpenseWithSplits(db, snapshot.id);
				if (!currentExpense) {
					throw new DoError(
						"CONFLICT",
						"One or more affected expenses no longer exist",
					);
				}
				if (currentExpense.version !== snapshot.version) {
					throw new DoError(
						"CONFLICT",
						"One or more affected expenses have changed since this action",
					);
				}
			}

			const undoingMerge =
				fromPayload.placeholder.status === "assigned";
			if (undoingMerge) {
				if (toPayload.placeholder.status !== "active") corruptSnapshot();
				if (!sameIdSet(fromPayload.affectedExpenses, toPayload.affectedExpenses)) {
					corruptSnapshot();
				}
				for (const snapshot of toPayload.deletedSettlements) {
					if (getExpenseWithSplits(db, snapshot.id)) {
						throw new DoError(
							"CONFLICT",
							"A settlement deleted by this action has been recreated",
						);
					}
				}
				if (!toPayload.targetWasAlreadyMember) {
					if (!currentTarget || currentTarget.status !== "active") {
						throw new DoError(
							"CONFLICT",
							"Group membership has changed since this action",
						);
					}
					if (countActiveMembers(db) <= 1) {
						throw new DoError(
							"CONFLICT",
							"Cannot remove the last member of the group",
						);
					}
				}

				// Restore placeholder to active with its pre-merge revision.
				db.update(placeholder)
					.set({
						status: "active",
						assignedToUserId: null,
						updatedAt: now,
						version: toPayload.placeholder.version,
					})
					.where(eq(placeholder.id, placeholderId))
					.run();

				// Restore pre-merge expenses with their exact pre-merge revisions.
				const restoredAffected: DoExpense[] = [];
				for (const snapshot of toPayload.affectedExpenses) {
					const currentExpense = getExpenseWithSplits(db, snapshot.id);
					if (!currentExpense) {
						throw new DoError(
							"CONFLICT",
							"One or more affected expenses no longer exist",
						);
					}
					assertPlaceholdersActiveForExpense(db, snapshot);
					db.update(expense)
						.set({
							kind: snapshot.kind,
							description: snapshot.description,
							amountCents: snapshot.amountCents,
							paidById: snapshot.paidById,
							version: snapshot.version,
							createdAt: snapshot.createdAt,
							updatedAt: now,
						})
						.where(eq(expense.id, snapshot.id))
						.run();
					replaceExpenseSplits(db, snapshot.id, snapshot.splits);
					restoredAffected.push({
						...snapshot,
						version: snapshot.version,
						updatedAt: now,
					});
				}

				// Re-insert deleted self-settlements with original ids/versions.
				const restoredSettlements: DoExpense[] = [];
				for (const snapshot of toPayload.deletedSettlements) {
					if (getExpenseWithSplits(db, snapshot.id)) {
						throw new DoError(
							"CONFLICT",
							"A settlement deleted by this action has been recreated",
						);
					}
					assertPlaceholdersActiveForExpense(db, snapshot);
					insertExpenseWithSplits(db, snapshot);
					restoredSettlements.push(snapshot);
				}

				let resultingTarget: DoMember | null = currentTarget
					? rowToDoMember(currentTarget)
					: null;
				let undoDirectoryChanged = false;
				if (toPayload.targetWasAlreadyMember) {
					const targetBefore = toPayload.targetMember;
					if (!targetBefore) corruptSnapshot();
					db.update(member)
						.set({
							status: "active",
							joinedAt: targetBefore.joinedAt,
							removedAt: null,
							version: targetBefore.version,
						})
						.where(eq(member.userId, targetUserId))
						.run();
					const updatedTarget = getMemberRow(db, targetUserId);
					resultingTarget = updatedTarget
						? rowToDoMember(updatedTarget)
						: null;
				} else if (
					currentTarget &&
					currentTarget.status === "active" &&
					countActiveMembers(db) > 1
				) {
					const priorRemoved =
						toPayload.targetMember &&
						toPayload.targetMember.status === "removed"
							? toPayload.targetMember
							: null;
					db.update(member)
						.set({
							status: "removed",
							joinedAt: priorRemoved
								? priorRemoved.joinedAt
								: currentTarget.joinedAt,
							removedAt: priorRemoved
								? priorRemoved.removedAt
								: now,
							version: priorRemoved ? priorRemoved.version : 0,
						})
						.where(eq(member.userId, targetUserId))
						.run();
					undoDirectoryChanged = true;
					const updatedTarget = getMemberRow(db, targetUserId);
					resultingTarget = updatedTarget
						? rowToDoMember(updatedTarget)
						: null;
				}

				const updatedPlaceholder = db
					.select()
					.from(placeholder)
					.where(eq(placeholder.id, placeholderId))
					.get();
				if (!updatedPlaceholder) {
					throw new Error("Failed to update placeholder");
				}
				after = {
					kind: "placeholder.assigned",
					placeholder: rowToDoPlaceholder(updatedPlaceholder),
					targetUserId,
					targetMember: resultingTarget,
					targetWasAlreadyMember: toPayload.targetWasAlreadyMember,
					addedMember: toPayload.addedMember,
					affectedExpenses: restoredAffected,
					deletedSettlements: restoredSettlements,
				} satisfies PlaceholderAssignedSnapshot;
				directoryChanged = undoDirectoryChanged;
				break;
			}

			// Redoing the merge (from active state to assigned state).
			if (toPayload.placeholder.status !== "assigned") corruptSnapshot();
			if (!sameIdSet(fromPayload.affectedExpenses, toPayload.affectedExpenses)) {
				corruptSnapshot();
			}
			for (const snapshot of fromPayload.deletedSettlements) {
				const currentExpense = getExpenseWithSplits(db, snapshot.id);
				if (!currentExpense) {
					throw new DoError(
						"CONFLICT",
						"A settlement deleted by this action no longer exists",
					);
				}
				if (currentExpense.version !== snapshot.version) {
					throw new DoError(
						"CONFLICT",
						"A settlement deleted by this action has changed",
					);
				}
			}

			let redoDirectoryChanged = false;
			let targetMemberRow = currentTarget;
			const targetAfter = toPayload.targetMember;
			if (!fromPayload.targetWasAlreadyMember) {
				if (!targetAfter) corruptSnapshot();
				if (targetMemberRow) {
					db.update(member)
						.set({
							status: "active",
							joinedAt: targetAfter.joinedAt,
							removedAt: null,
							version: targetAfter.version,
						})
						.where(eq(member.userId, targetUserId))
						.run();
					redoDirectoryChanged = true;
				} else {
					db.insert(member)
						.values({
							userId: targetUserId,
							status: "active",
							joinedAt: targetAfter.joinedAt,
							removedAt: null,
							version: targetAfter.version,
						})
						.run();
					redoDirectoryChanged = true;
				}
				targetMemberRow = getMemberRow(db, targetUserId);
			} else if (
				!targetMemberRow ||
				targetMemberRow.status !== "active"
			) {
				throw new DoError(
					"CONFLICT",
					"Group membership has changed since this action",
				);
			} else {
				if (!targetAfter) corruptSnapshot();
				db.update(member)
					.set({ version: targetAfter.version })
					.where(eq(member.userId, targetUserId))
					.run();
				targetMemberRow = getMemberRow(db, targetUserId);
			}

			const targetVersions = new Map(
				toPayload.affectedExpenses.map((item) => [item.id, item.version]),
			);
			const merge = applyPlaceholderMerge(
				db,
				placeholderId,
				targetUserId,
				now,
				(expenseId) => {
					const version = targetVersions.get(expenseId);
					if (version === undefined) {
						throw new DoError(
							"CONFLICT",
							"Expenses involving this placeholder have changed since this action",
						);
					}
					return version;
				},
			);
			if (
				!sameIdSet(merge.modifiedBefore, fromPayload.affectedExpenses) ||
				!sameIdSet(merge.deletedSettlements, fromPayload.deletedSettlements)
			) {
				throw new DoError(
					"CONFLICT",
					"Expenses involving this placeholder have changed since this action",
				);
			}

			db.update(placeholder)
				.set({
					status: "assigned",
					assignedToUserId: targetUserId,
					updatedAt: now,
					version: toPayload.placeholder.version,
				})
				.where(eq(placeholder.id, placeholderId))
				.run();
			const updatedPlaceholder = db
				.select()
				.from(placeholder)
				.where(eq(placeholder.id, placeholderId))
				.get();
			if (!updatedPlaceholder) {
				throw new Error("Failed to update placeholder");
			}
			after = {
				kind: "placeholder.assigned",
				placeholder: rowToDoPlaceholder(updatedPlaceholder),
				targetUserId,
				targetMember: targetMemberRow
					? rowToDoMember(targetMemberRow)
					: null,
				targetWasAlreadyMember: fromPayload.targetWasAlreadyMember,
				addedMember: fromPayload.addedMember,
				affectedExpenses: merge.modifiedAfter,
				deletedSettlements: [],
			} satisfies PlaceholderAssignedSnapshot;
			directoryChanged = redoDirectoryChanged;
			break;
		}

		case "expense.created":
		case "settlement.created":
		case "expense.deleted":
		case "settlement.deleted":
		case "expense.updated": {
			if (from && from.kind !== kind) corruptSnapshot();
			if (to && to.kind !== kind) corruptSnapshot();
			if (!from && !to) corruptSnapshot();
			const isSettlementKind =
				kind === "settlement.created" || kind === "settlement.deleted";

			if (from === null) {
				if (!to) corruptSnapshot();
				if (kind === "expense.updated") corruptSnapshot();
				if (
					(isSettlementKind && to.expense.kind !== "settlement") ||
					(!isSettlementKind && to.expense.kind !== "expense")
				) {
					corruptSnapshot();
				}
				if (getExpenseWithSplits(db, to.expense.id)) {
					throw new DoError(
						"CONFLICT",
						"A transaction with this id already exists",
					);
				}
				assertPlaceholdersActiveForExpense(db, to.expense);
				insertExpenseWithSplits(db, to.expense);
				after = makeExpenseSnapshot(kind, to.expense);
			} else if (to === null) {
				const currentExpense = getExpenseWithSplits(
					db,
					from.expense.id,
				);
				if (!currentExpense) {
					throw new DoError(
						"CONFLICT",
						"Transaction no longer exists",
					);
				}
				if (currentExpense.version !== from.expense.version) {
					throw new DoError(
						"CONFLICT",
						"Transaction has changed since this action",
					);
				}
				if (currentExpense.kind !== from.expense.kind) {
					throw new DoError(
						"CONFLICT",
						"Transaction has changed since this action",
					);
				}
				deleteExpenseWithSplits(db, from.expense.id);
				after = null;
			} else {
				if (kind !== "expense.updated") corruptSnapshot();
				if (from.expense.id !== to.expense.id) corruptSnapshot();
				if (from.expense.kind !== "expense") corruptSnapshot();
				const currentExpense = getExpenseWithSplits(
					db,
					from.expense.id,
				);
				if (!currentExpense) {
					throw new DoError("CONFLICT", "Expense no longer exists");
				}
				if (currentExpense.version !== from.expense.version) {
					throw new DoError(
						"CONFLICT",
						"Expense has changed since this action",
					);
				}
				assertPlaceholdersActiveForExpense(db, to.expense);
				db.update(expense)
					.set({
						kind: to.expense.kind,
						description: to.expense.description,
						amountCents: to.expense.amountCents,
						paidById: to.expense.paidById,
						version: to.expense.version,
						createdAt: to.expense.createdAt,
						updatedAt: now,
					})
					.where(eq(expense.id, to.expense.id))
					.run();
				replaceExpenseSplits(db, to.expense.id, to.expense.splits);
				after = makeExpenseSnapshot("expense.updated", {
					...to.expense,
					version: to.expense.version,
					updatedAt: now,
				});
			}
			directoryChanged = false;
			break;
		}

		default: {
			// Exhaustiveness guard.
			const neverKind: never = kind;
			throw new DoError(
				"INVALID",
				`Unsupported history action: ${String(neverKind)}`,
			);
		}
	}

	const receipt = appendHistory(db, {
		actorUserId: input.actorUserId,
		actionType: "undo",
		entityType: target.entityType,
		entityId: target.entityId,
		summary: {
			undoneSeq: target.seq,
			undoneActionType: target.actionType,
			undoneEntityType: target.entityType,
			undoneSummary: parseHistorySummary(target.summaryJson),
		},
		before: from,
		after,
		revertsSeq: target.seq,
		createdAt: now,
		prune: false,
	});
	db.update(actionHistory)
		.set({ revertedBySeq: receipt.seq })
		.where(eq(actionHistory.seq, target.seq))
		.run();
	pruneHistory(db);

	return {
		receipt: {
			...receipt,
			undoneSeq: target.seq,
			undoneActionType: target.actionType,
		},
		directoryChanged,
	};
}

export function parseHistorySummary(
	summaryJson: string,
): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(summaryJson);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// Fall through to empty summary.
	}
	return {};
}

export function rowToHistoryEntry(row: ActionHistoryRow) {
	return {
		seq: row.seq,
		id: row.id,
		actorUserId: row.actorUserId,
		actionType: row.actionType,
		entityType: row.entityType,
		entityId: row.entityId,
		summary: parseHistorySummary(row.summaryJson),
		revertsSeq: row.revertsSeq,
		revertedBySeq: row.revertedBySeq,
		createdAt: row.createdAt,
	};
}
