import { DurableObject } from "cloudflare:workers";
import { and, count, desc, eq, inArray, lt, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { lazyImportGroupFromD1, syncDirectoryToD1 } from "./d1-sync";
import { doMigrations } from "./migrations";
import {
	actionHistory,
	doSchema,
	expense,
	groupMeta,
	member,
	placeholder,
	type DoDb,
	type DoExecutor,
} from "./schema";
import {
	DoError,
	MAX_HISTORY_ENTRIES,
	type DoExpense,
	type DoGroupMeta,
	type DoMember,
	type DoPlaceholder,
	type DoResult,
	type ExpenseMutationReceipt,
	type ExpenseSplitDiff,
	type GroupExportWire,
	type GroupSnapshotWire,
	type GroupSummaryWire,
	type GroupTransactionsCursor,
	type GroupTransactionsWire,
	type HistoryActionType,
	type HistoryEntityType,
	type HistoryEntryWire,
	type MutationReceipt,
	type PlaceholderAssignedSnapshot,
	type PlaceholderMutationReceipt,
	type UndoReceipt,
} from "./types";
import {
	allocateRevision,
	appendHistory,
	applyPlaceholderMerge,
	bumpDirectoryVersion,
	countActiveMembers,
	deleteExpenseWithSplits,
	getAllExpensesWithSplits,
	getExpenseWithSplits,
	getMemberRow,
	insertExpenseWithSplits,
	placeholderIsReferenced,
	replaceExpenseSplits,
	requireActiveMember,
	requireActiveParticipant,
	rowToHistoryEntry,
	rowToDoMember,
	rowToDoMeta,
	rowToDoPlaceholder,
	runUndo,
} from "./undo";

export interface GroupDoEnv {
	DB: D1Database;
	GROUP_LEDGER: DurableObjectNamespace<GroupLedger>;
}

const DEFAULT_HISTORY_LIMIT = 50;

function clampHistoryLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return DEFAULT_HISTORY_LIMIT;
	}
	const truncated = Math.trunc(value);
	if (truncated < 1) return 1;
	if (truncated > MAX_HISTORY_ENTRIES) return MAX_HISTORY_ENTRIES;
	return truncated;
}

function validateExpenseInput(input: {
	description: string;
	amountCents: number;
	splits: { participantId: string; amountCents: number }[];
}): { description: string } {
	if (typeof input.description !== "string") {
		throw new DoError("INVALID", "Description is required");
	}
	const description = input.description.trim();
	if (description.length === 0) {
		throw new DoError("INVALID", "Description is required");
	}
	if (description.length > 200) {
		throw new DoError("INVALID", "Description is too long");
	}
	if (
		!Number.isInteger(input.amountCents) ||
		input.amountCents === 0
	) {
		throw new DoError(
			"INVALID",
			"Amount must be a non-zero whole number of cents",
		);
	}
	if (!Array.isArray(input.splits) || input.splits.length === 0) {
		throw new DoError("INVALID", "Add at least one participant");
	}
	let sum = 0;
	const seen = new Set<string>();
	for (const split of input.splits) {
		if (
			typeof split.participantId !== "string" ||
			split.participantId.length === 0
		) {
			throw new DoError("INVALID", "Invalid participant");
		}
		if (
			!Number.isInteger(split.amountCents) ||
			split.amountCents === 0
		) {
			throw new DoError(
				"INVALID",
				"Split amounts must be non-zero whole cents",
			);
		}
		if (
			Math.sign(split.amountCents) !== Math.sign(input.amountCents)
		) {
			throw new DoError(
				"INVALID",
				"Split amounts must have the same sign as the total",
			);
		}
		if (seen.has(split.participantId)) {
			throw new DoError(
				"INVALID",
				"Each participant may only appear once",
			);
		}
		seen.add(split.participantId);
		sum += split.amountCents;
	}
	if (sum !== input.amountCents) {
		throw new DoError("INVALID", "Split amounts must sum to the total");
	}
	return { description };
}

const SUMMARY_USER_ID_KEYS = [
	"paidById",
	"fromId",
	"toId",
	"userId",
	"targetUserId",
	"previousPaidById",
] as const;

function collectReferencedRealUserIds(input: {
	activeMemberIds?: readonly string[];
	expenses: readonly DoExpense[];
	placeholders: readonly DoPlaceholder[];
	history?: readonly HistoryEntryWire[];
}): string[] {
	const placeholderIds = new Set(input.placeholders.map((p) => p.id));
	const referenced = new Set<string>();
	const add = (userId: string | null | undefined) => {
		if (typeof userId !== "string" || userId.length === 0) return;
		if (placeholderIds.has(userId)) return;
		referenced.add(userId);
	};
	for (const userId of input.activeMemberIds ?? []) add(userId);
	for (const target of input.expenses) {
		add(target.paidById);
		for (const split of target.splits) add(split.participantId);
	}
	for (const item of input.placeholders) add(item.assignedToUserId);
	const scanSummary = (value: unknown, seen: WeakSet<object>): void => {
		if (!value || typeof value !== "object") return;
		if (seen.has(value)) return;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) scanSummary(item, seen);
			return;
		}
		const record = value as Record<string, unknown>;
		for (const key of SUMMARY_USER_ID_KEYS) {
			const field = record[key];
			if (typeof field === "string") add(field);
		}
		if (Array.isArray(record.splitChanges)) {
			for (const change of record.splitChanges) {
				if (!change || typeof change !== "object") continue;
				const participantId = (change as Record<string, unknown>)
					.participantId;
				if (typeof participantId === "string") add(participantId);
			}
		}
		for (const nested of Object.values(record)) {
			if (nested && typeof nested === "object") {
				scanSummary(nested, seen);
			}
		}
	};
	for (const entry of input.history ?? []) {
		add(entry.actorUserId);
		scanSummary(entry.summary, new WeakSet<object>());
	}
	return Array.from(referenced).sort();
}

export class GroupLedger extends DurableObject<GroupDoEnv> {
	private readonly db: DoDb;
	private syncInFlight: Promise<void> | null = null;

	constructor(ctx: DurableObjectState, env: GroupDoEnv) {
		super(ctx, env);
		this.db = drizzle(ctx.storage, { schema: doSchema });
		ctx.storage.sql.exec("PRAGMA foreign_keys = ON;");
		ctx.blockConcurrencyWhile(async () => {
			await migrate(this.db, doMigrations);
			try {
				const meta = this.db
					.select({
						directoryVersion: groupMeta.directoryVersion,
						syncedDirectoryVersion:
							groupMeta.syncedDirectoryVersion,
					})
					.from(groupMeta)
					.where(eq(groupMeta.id, 1))
					.get();
				if (
					meta &&
					meta.syncedDirectoryVersion < meta.directoryVersion
				) {
					await ctx.storage.setAlarm(Date.now() + 1_000);
				}
			} catch (error) {
				console.error(
					"GroupLedger failed to schedule initial directory sync alarm",
					{
						error:
							error instanceof Error
								? error.message
								: "unknown error",
					},
				);
			}
		});
	}

	private async runResult<T>(
		fn: () => T | Promise<T>,
	): Promise<DoResult<T>> {
		try {
			return { ok: true, data: await fn() };
		} catch (error) {
			if (error instanceof DoError) {
				return { ok: false, error: error.message, code: error.code };
			}
			throw error;
		}
	}

	private async ensureGroupImported(groupId: string): Promise<void> {
		const readMeta = () =>
			this.db
				.select({ id: groupMeta.id, groupId: groupMeta.groupId })
				.from(groupMeta)
				.where(eq(groupMeta.id, 1))
				.get();
		const existing = readMeta();
		if (existing) {
			if (existing.groupId !== groupId) {
				throw new DoError("NOT_FOUND", "Group not found");
			}
			return;
		}
		await this.ctx.blockConcurrencyWhile(async () => {
			const inside = readMeta();
			if (inside) {
				if (inside.groupId !== groupId) {
					throw new DoError("NOT_FOUND", "Group not found");
				}
				return;
			}
			await lazyImportGroupFromD1(
				this.env.DB,
				this.db,
				this.ctx.storage,
				groupId,
			);
		});
		const after = readMeta();
		if (!after || after.groupId !== groupId) {
			throw new DoError("NOT_FOUND", "Group not found");
		}
	}

	private readDirectorySyncState(): {
		directoryVersion: number;
		syncedDirectoryVersion: number;
	} | null {
		return (
			this.db
				.select({
					directoryVersion: groupMeta.directoryVersion,
					syncedDirectoryVersion: groupMeta.syncedDirectoryVersion,
				})
				.from(groupMeta)
				.where(eq(groupMeta.id, 1))
				.get() ?? null
		);
	}

	private async setSyncAlarm(
		delayMs: number,
		reason: string,
		groupId?: string,
	): Promise<void> {
		try {
			await this.ctx.storage.setAlarm(Date.now() + delayMs);
		} catch (error) {
			console.error(
				`GroupLedger failed to schedule directory sync alarm (${reason})`,
				{
					...(groupId ? { groupId } : {}),
					error:
						error instanceof Error ? error.message : "unknown error",
				},
			);
		}
	}

	private async clearSyncAlarm(): Promise<void> {
		try {
			await this.ctx.storage.deleteAlarm();
		} catch (error) {
			console.error(
				"GroupLedger failed to clear directory sync alarm",
				{
					error:
						error instanceof Error ? error.message : "unknown error",
				},
			);
		}
	}

	/**
	 * Serializes directory syncs per DO instance. A safety-net alarm is set
	 * before awaiting the D1 batch so an eviction mid-sync self-heals.
	 */
	private async syncDirectory(groupId: string): Promise<boolean> {
		await this.setSyncAlarm(10_000, "safety-net", groupId);

		if (this.syncInFlight) {
			await this.syncInFlight;
		}

		while (true) {
			const state = this.readDirectorySyncState();
			if (
				!state ||
				state.syncedDirectoryVersion >= state.directoryVersion
			) {
				await this.clearSyncAlarm();
				return true;
			}
			if (this.syncInFlight) {
				await this.syncInFlight;
				continue;
			}

			let ok = false;
			const run = (async () => {
				try {
					ok = await syncDirectoryToD1(this.env.DB, this.db);
				} catch (error) {
					console.error("syncDirectoryToD1 threw unexpectedly", {
						groupId,
						error:
							error instanceof Error
								? error.message
								: "unknown error",
					});
					ok = false;
				}
				if (!ok) {
					await this.setSyncAlarm(5_000, "failure", groupId);
				}
			})();
			this.syncInFlight = run;
			try {
				await run;
			} finally {
				if (this.syncInFlight === run) {
					this.syncInFlight = null;
				}
			}
			if (!ok) {
				return false;
			}
		}
	}

	private async syncDirectoryAfterCommit(groupId: string): Promise<void> {
		await this.syncDirectory(groupId);
	}

	private async mutate<T>(
		groupId: string,
		fn: (
			tx: DoExecutor,
		) => { data: T; directoryChanged: boolean },
	): Promise<DoResult<T>> {
		return this.runResult(async () => {
			await this.ensureGroupImported(groupId);
			const outcome = this.db.transaction((tx) => {
				const result = fn(tx);
				if (result.directoryChanged) {
					bumpDirectoryVersion(tx, Date.now());
				}
				return result;
			});
			if (outcome.directoryChanged) {
				await this.syncDirectoryAfterCommit(groupId);
			}
			return outcome.data;
		});
	}

	// -----------------------------------------------------------------------
	// RPC methods
	// -----------------------------------------------------------------------

	async initGroup(input: {
		groupId: string;
		name: string;
		createdByUserId: string;
		memberUserIds: string[];
	}): Promise<DoResult<MutationReceipt>> {
		return this.runResult(async () => {
			if (!input.groupId) {
				throw new DoError("INVALID", "Missing group");
			}
			const name = typeof input.name === "string" ? input.name.trim() : "";
			if (name.length === 0) {
				throw new DoError("INVALID", "Name is required");
			}
			if (name.length > 80) {
				throw new DoError("INVALID", "Name is too long");
			}
			if (!input.createdByUserId) {
				throw new DoError("INVALID", "Missing creator");
			}
			if (!Array.isArray(input.memberUserIds)) {
				throw new DoError("INVALID", "Invalid member list");
			}
			for (const userId of input.memberUserIds) {
				if (typeof userId !== "string" || userId.length === 0) {
					throw new DoError("INVALID", "Invalid member id");
				}
			}
			const memberUserIds = Array.from(
				new Set([input.createdByUserId, ...input.memberUserIds]),
			);
			const outcome = this.db.transaction((tx) => {
				const existing = tx
					.select({ id: groupMeta.id })
					.from(groupMeta)
					.where(eq(groupMeta.id, 1))
					.get();
				if (existing) {
					throw new DoError("CONFLICT", "Group already exists");
				}
				const now = Date.now();
				const meta: DoGroupMeta = {
					groupId: input.groupId,
					name,
					createdByUserId: input.createdByUserId,
					nextRevision: 1,
					version: 0,
					createdAt: now,
					updatedAt: now,
				};
				tx.insert(groupMeta)
					.values({
						id: 1,
						groupId: input.groupId,
						name,
						createdByUserId: input.createdByUserId,
						directoryVersion: 1,
						syncedDirectoryVersion: 0,
						nextRevision: 1,
						version: 0,
						createdAt: now,
						updatedAt: now,
					})
					.run();
				for (const userId of memberUserIds) {
					tx.insert(member)
						.values({
							userId,
							status: "active",
							version: 0,
							joinedAt: now,
							removedAt: null,
						})
						.run();
				}
				const receipt = appendHistory(tx, {
					actorUserId: input.createdByUserId,
					actionType: "group.created",
					entityType: "group",
					entityId: input.groupId,
					summary: { name, memberCount: memberUserIds.length },
					before: null,
					after: { kind: "group.created", meta },
					createdAt: now,
				});
				return { data: receipt, directoryChanged: true };
			});
			if (outcome.directoryChanged) {
				await this.syncDirectoryAfterCommit(input.groupId);
			}
			return outcome.data;
		});
	}

	async importFromD1(input: { groupId: string }): Promise<
		DoResult<{
			imported: boolean;
			expenseCount: number;
			memberCount: number;
			placeholderCount: number;
		}>
	> {
		return this.runResult(async () => {
			if (!input.groupId) {
				throw new DoError("INVALID", "Missing group");
			}
			const imported = await lazyImportGroupFromD1(
				this.env.DB,
				this.db,
				this.ctx.storage,
				input.groupId,
			);
			const meta = this.db
				.select({ groupId: groupMeta.groupId })
				.from(groupMeta)
				.where(eq(groupMeta.id, 1))
				.get();
			if (!meta || meta.groupId !== input.groupId) {
				throw new DoError("NOT_FOUND", "Group not found");
			}
			const expenseCount =
				this.db.select({ value: count() }).from(expense).get()?.value ??
				0;
			const memberCount =
				this.db
					.select({ value: count() })
					.from(member)
					.where(eq(member.status, "active"))
					.get()?.value ?? 0;
			const placeholderCount =
				this.db
					.select({ value: count() })
					.from(placeholder)
					.where(eq(placeholder.status, "active"))
					.get()?.value ?? 0;
			return { imported, expenseCount, memberCount, placeholderCount };
		});
	}

	async getGroupSnapshot(input: {
		groupId: string;
		actorUserId: string;
		historyLimit?: number;
	}): Promise<DoResult<GroupSnapshotWire>> {
		return this.runResult(async () => {
			await this.ensureGroupImported(input.groupId);
			requireActiveMember(this.db, input.actorUserId);
			const metaRow = this.db
				.select()
				.from(groupMeta)
				.where(eq(groupMeta.id, 1))
				.get();
			if (!metaRow) {
				throw new DoError("NOT_FOUND", "Group not found");
			}
			const activeMembers = this.db
				.select({ userId: member.userId })
				.from(member)
				.where(eq(member.status, "active"))
				.orderBy(member.joinedAt, member.userId)
				.all();
			const placeholderRows = this.db
				.select()
				.from(placeholder)
				.orderBy(placeholder.createdAt, placeholder.id)
				.all();
			const placeholders = placeholderRows.map(rowToDoPlaceholder);
			const expenses = getAllExpensesWithSplits(this.db);
			const limit = clampHistoryLimit(input.historyLimit);
			const historyRows = this.db
				.select()
				.from(actionHistory)
				.orderBy(desc(actionHistory.seq))
				.limit(limit + 1)
				.all();
			const hasMoreHistory = historyRows.length > limit;
			const history: HistoryEntryWire[] = historyRows
				.slice(0, limit)
				.map(rowToHistoryEntry);
			const activeMemberIds = activeMembers.map((row) => row.userId);
			return {
				meta: rowToDoMeta(metaRow),
				activeMemberIds,
				placeholders,
				expenses,
				referencedRealUserIds: collectReferencedRealUserIds({
					activeMemberIds,
					expenses,
					placeholders,
					history,
				}),
				history,
				hasMoreHistory,
			};
		});
	}

	async getExportData(input: {
		groupId: string;
		actorUserId: string;
	}): Promise<DoResult<GroupExportWire>> {
		return this.runResult(async () => {
			await this.ensureGroupImported(input.groupId);
			requireActiveMember(this.db, input.actorUserId);
			const metaRow = this.db
				.select()
				.from(groupMeta)
				.where(eq(groupMeta.id, 1))
				.get();
			if (!metaRow) {
				throw new DoError("NOT_FOUND", "Group not found");
			}
			const placeholderRows = this.db
				.select()
				.from(placeholder)
				.orderBy(placeholder.createdAt, placeholder.id)
				.all();
			const placeholders = placeholderRows.map(rowToDoPlaceholder);
			const expenses = getAllExpensesWithSplits(this.db);
			return {
				groupName: metaRow.name,
				expenses,
				placeholders,
				referencedRealUserIds: collectReferencedRealUserIds({
					expenses,
					placeholders,
				}),
			};
		});
	}

	async getGroupSummary(input: {
		groupId: string;
		actorUserId: string;
	}): Promise<DoResult<GroupSummaryWire>> {
		return this.runResult(async () => {
			await this.ensureGroupImported(input.groupId);
			return this.db.transaction((tx) => {
				requireActiveMember(tx, input.actorUserId);
				const metaRow = tx
					.select({ groupId: groupMeta.groupId, name: groupMeta.name })
					.from(groupMeta)
					.where(eq(groupMeta.id, 1))
					.get();
				if (!metaRow || metaRow.groupId !== input.groupId) {
					throw new DoError("NOT_FOUND", "Group not found");
				}
				return { id: metaRow.groupId, name: metaRow.name };
			});
		});
	}

	async listGroupTransactions(input: {
		groupId: string;
		actorUserId: string;
		limit: number;
		before?: GroupTransactionsCursor;
	}): Promise<DoResult<GroupTransactionsWire>> {
		return this.runResult(async () => {
			await this.ensureGroupImported(input.groupId);
			return this.db.transaction((tx) => {
				requireActiveMember(tx, input.actorUserId);
				const metaRow = tx
					.select({ groupId: groupMeta.groupId })
					.from(groupMeta)
					.where(eq(groupMeta.id, 1))
					.get();
				if (!metaRow || metaRow.groupId !== input.groupId) {
					throw new DoError("NOT_FOUND", "Group not found");
				}

				const { limit, before } = input;
				if (
					typeof limit !== "number" ||
					!Number.isInteger(limit) ||
					limit < 1 ||
					limit > 100
				) {
					throw new DoError(
						"INVALID",
						"Limit must be an integer between 1 and 100",
					);
				}
				if (
					before !== undefined &&
					(
						before === null ||
						typeof before !== "object" ||
						typeof before.id !== "string" ||
						before.id.length === 0 ||
						!Number.isSafeInteger(before.createdAt)
					)
				) {
					throw new DoError("INVALID", "Invalid pagination cursor");
				}

				const cursorFilter =
					before !== undefined
						? or(
								lt(expense.createdAt, before.createdAt),
								and(
									eq(expense.createdAt, before.createdAt),
									lt(expense.id, before.id),
								),
							)
						: undefined;
				const rows = tx
					.select({
						id: expense.id,
						kind: expense.kind,
						description: expense.description,
						amountCents: expense.amountCents,
						createdAt: expense.createdAt,
						paidById: expense.paidById,
					})
					.from(expense)
					.where(cursorFilter)
					.orderBy(desc(expense.createdAt), desc(expense.id))
					.limit(limit + 1)
					.all();
				const hasMore = rows.length > limit;
				const transactions = rows.slice(0, limit);
				const last = transactions[transactions.length - 1];

				const payerIds = Array.from(
					new Set(transactions.map((row) => row.paidById)),
				);
				const placeholders: { id: string; name: string }[] = [];
				for (let index = 0; index < payerIds.length; index += 50) {
					const chunk = payerIds.slice(index, index + 50);
					placeholders.push(
						...tx
							.select({ id: placeholder.id, name: placeholder.name })
							.from(placeholder)
							.where(inArray(placeholder.id, chunk))
							.all(),
					);
				}
				return {
					transactions,
					nextBefore:
						hasMore && last !== undefined
							? { createdAt: last.createdAt, id: last.id }
							: null,
					placeholders,
				};
			});
		});
	}

	async listHistory(input: {
		groupId: string;
		actorUserId: string;
		limit?: number;
		beforeSeq?: number;
	}): Promise<
		DoResult<{ entries: HistoryEntryWire[]; hasMore: boolean }>
	> {
		return this.runResult(async () => {
			await this.ensureGroupImported(input.groupId);
			requireActiveMember(this.db, input.actorUserId);
			const limit = clampHistoryLimit(input.limit);
			const rows =
				input.beforeSeq !== undefined
					? this.db
							.select()
							.from(actionHistory)
							.where(lt(actionHistory.seq, input.beforeSeq))
							.orderBy(desc(actionHistory.seq))
							.limit(limit + 1)
							.all()
					: this.db
							.select()
							.from(actionHistory)
							.orderBy(desc(actionHistory.seq))
							.limit(limit + 1)
							.all();
			const hasMore = rows.length > limit;
			return {
				entries: rows.slice(0, limit).map(rowToHistoryEntry),
				hasMore,
			};
		});
	}

	async createExpense(input: {
		groupId: string;
		actorUserId: string;
		description: string;
		amountCents: number;
		paidById: string;
		transactionDateMs: number;
		splits: { participantId: string; amountCents: number }[];
	}): Promise<DoResult<ExpenseMutationReceipt>> {
		return this.mutate(input.groupId, (tx) => {
			requireActiveMember(tx, input.actorUserId);
			const { description } = validateExpenseInput(input);
			if (typeof input.paidById !== "string" || !input.paidById) {
				throw new DoError("INVALID", "Select who paid");
			}
			if (!Number.isFinite(input.transactionDateMs)) {
				throw new DoError("INVALID", "Select a valid transaction date");
			}
			requireActiveParticipant(tx, input.paidById);
			for (const split of input.splits) {
				requireActiveParticipant(tx, split.participantId);
			}
			const now = Date.now();
			const revision = allocateRevision(tx);
			const expenseId = crypto.randomUUID();
			const target: DoExpense = {
				id: expenseId,
				kind: "expense",
				description,
				amountCents: input.amountCents,
				paidById: input.paidById,
				version: revision,
				createdAt: input.transactionDateMs,
				updatedAt: now,
				splits: input.splits.map((split) => ({
					id: crypto.randomUUID(),
					participantId: split.participantId,
					amountCents: split.amountCents,
				})),
			};
			insertExpenseWithSplits(tx, target);
			const receipt = appendHistory(tx, {
				actorUserId: input.actorUserId,
				actionType: "expense.created",
				entityType: "expense",
				entityId: expenseId,
				summary: {
					description,
					amountCents: input.amountCents,
					paidById: input.paidById,
					splitCount: target.splits.length,
				},
				before: null,
				after: { kind: "expense.created", expense: target },
				createdAt: now,
			});
			return {
				data: { ...receipt, expenseId },
				directoryChanged: false,
			};
		});
	}

	async updateExpense(input: {
		groupId: string;
		actorUserId: string;
		expenseId: string;
		description: string;
		amountCents: number;
		paidById: string;
		transactionDateMs: number;
		splits: { participantId: string; amountCents: number }[];
	}): Promise<DoResult<ExpenseMutationReceipt>> {
		return this.mutate(input.groupId, (tx) => {
			requireActiveMember(tx, input.actorUserId);
			const { description } = validateExpenseInput(input);
			if (typeof input.paidById !== "string" || !input.paidById) {
				throw new DoError("INVALID", "Select who paid");
			}
			if (!Number.isFinite(input.transactionDateMs)) {
				throw new DoError("INVALID", "Select a valid transaction date");
			}
			if (!input.expenseId) {
				throw new DoError("INVALID", "Missing expense");
			}
			const existing = getExpenseWithSplits(tx, input.expenseId);
			if (!existing || existing.kind !== "expense") {
				throw new DoError("NOT_FOUND", "Expense not found");
			}
			requireActiveParticipant(tx, input.paidById);
			for (const split of input.splits) {
				requireActiveParticipant(tx, split.participantId);
			}
			const now = Date.now();
			const nextVersion = allocateRevision(tx);
			const nextSplits = input.splits.map((split) => ({
				id: crypto.randomUUID(),
				participantId: split.participantId,
				amountCents: split.amountCents,
			}));
			const previousByParticipant = new Map(
				existing.splits.map((split) => [
					split.participantId,
					split.amountCents,
				]),
			);
			const nextByParticipant = new Map(
				nextSplits.map((split) => [
					split.participantId,
					split.amountCents,
				]),
			);
			const splitParticipantIds = new Set([
				...previousByParticipant.keys(),
				...nextByParticipant.keys(),
			]);
			const splitChanges: ExpenseSplitDiff[] = Array.from(
				splitParticipantIds,
			)
				.map((participantId) => ({
					participantId,
					previousCents:
						previousByParticipant.get(participantId) ?? null,
					nextCents: nextByParticipant.get(participantId) ?? null,
				}))
				.filter(
					(change) => change.previousCents !== change.nextCents,
				)
				.sort((left, right) =>
					left.participantId.localeCompare(right.participantId),
				);
			const updated: DoExpense = {
				...existing,
				description,
				amountCents: input.amountCents,
				paidById: input.paidById,
				version: nextVersion,
				createdAt: input.transactionDateMs,
				updatedAt: now,
				splits: nextSplits,
			};
			tx.update(expense)
				.set({
					description,
					amountCents: input.amountCents,
					paidById: input.paidById,
					version: nextVersion,
					createdAt: input.transactionDateMs,
					updatedAt: now,
				})
				.where(eq(expense.id, existing.id))
				.run();
			replaceExpenseSplits(tx, existing.id, nextSplits);
			const receipt = appendHistory(tx, {
				actorUserId: input.actorUserId,
				actionType: "expense.updated",
				entityType: "expense",
				entityId: existing.id,
				summary: {
					description,
					amountCents: input.amountCents,
					paidById: input.paidById,
					splitCount: nextSplits.length,
					previousDescription: existing.description,
					previousAmountCents: existing.amountCents,
					previousPaidById: existing.paidById,
					previousSplitCount: existing.splits.length,
					transactionDateMs: input.transactionDateMs,
					previousTransactionDateMs: existing.createdAt,
					splitChanges,
				},
				before: { kind: "expense.updated", expense: existing },
				after: { kind: "expense.updated", expense: updated },
				createdAt: now,
			});
			return {
				data: { ...receipt, expenseId: existing.id },
				directoryChanged: false,
			};
		});
	}

	async deleteTransaction(input: {
		groupId: string;
		actorUserId: string;
		kind: "expense" | "settlement";
		expenseId: string;
	}): Promise<
		DoResult<MutationReceipt & { kind: "expense" | "settlement" }>
	> {
		return this.mutate(input.groupId, (tx) => {
			requireActiveMember(tx, input.actorUserId);
			if (input.kind !== "expense" && input.kind !== "settlement") {
				throw new DoError("INVALID", "Invalid transaction kind");
			}
			const existing = getExpenseWithSplits(tx, input.expenseId);
			if (!existing || existing.kind !== input.kind) {
				throw new DoError(
					"NOT_FOUND",
					input.kind === "settlement"
						? "Settlement not found"
						: "Expense not found",
				);
			}
			const now = Date.now();
			deleteExpenseWithSplits(tx, existing.id);
			const actionType: HistoryActionType =
				input.kind === "settlement"
					? "settlement.deleted"
					: "expense.deleted";
			const entityType: HistoryEntityType =
				input.kind === "settlement" ? "settlement" : "expense";
			const before =
				input.kind === "settlement"
					? ({
							kind: "settlement.deleted",
							expense: existing,
						} as const)
					: ({
							kind: "expense.deleted",
							expense: existing,
						} as const);
			const receipt = appendHistory(tx, {
				actorUserId: input.actorUserId,
				actionType,
				entityType,
				entityId: existing.id,
				summary: {
					description: existing.description,
					amountCents: existing.amountCents,
					splitCount: existing.splits.length,
					...(input.kind === "settlement"
						? {
								fromId: existing.paidById,
								toId:
									existing.splits[0]?.participantId ??
									null,
							}
						: {}),
				},
				before,
				after: null,
				createdAt: now,
			});
			return {
				data: { ...receipt, kind: input.kind },
				directoryChanged: false,
			};
		});
	}

	async createSettlement(input: {
		groupId: string;
		actorUserId: string;
		fromId: string;
		toId: string;
		amountCents: number;
	}): Promise<DoResult<ExpenseMutationReceipt>> {
		return this.mutate(input.groupId, (tx) => {
			requireActiveMember(tx, input.actorUserId);
			if (
				!Number.isInteger(input.amountCents) ||
				input.amountCents <= 0
			) {
				throw new DoError(
					"INVALID",
					"Amount must be greater than zero",
				);
			}
			if (!input.fromId || !input.toId) {
				throw new DoError(
					"INVALID",
					"Select who is paying and who is being paid",
				);
			}
			if (input.fromId === input.toId) {
				throw new DoError(
					"INVALID",
					"From and to must be different users",
				);
			}
			requireActiveParticipant(tx, input.fromId);
			requireActiveParticipant(tx, input.toId);
			const now = Date.now();
			const revision = allocateRevision(tx);
			const expenseId = crypto.randomUUID();
			const target: DoExpense = {
				id: expenseId,
				kind: "settlement",
				description: "settle up",
				amountCents: input.amountCents,
				paidById: input.fromId,
				version: revision,
				createdAt: now,
				updatedAt: now,
				splits: [
					{
						id: crypto.randomUUID(),
						participantId: input.toId,
						amountCents: input.amountCents,
					},
				],
			};
			insertExpenseWithSplits(tx, target);
			const receipt = appendHistory(tx, {
				actorUserId: input.actorUserId,
				actionType: "settlement.created",
				entityType: "settlement",
				entityId: expenseId,
				summary: {
					amountCents: input.amountCents,
					fromId: input.fromId,
					toId: input.toId,
				},
				before: null,
				after: { kind: "settlement.created", expense: target },
				createdAt: now,
			});
			return {
				data: { ...receipt, expenseId },
				directoryChanged: false,
			};
		});
	}

	async addMember(input: {
		groupId: string;
		actorUserId: string;
		userId: string;
	}): Promise<DoResult<MutationReceipt & { alreadyMember: boolean }>> {
		return this.mutate<MutationReceipt & { alreadyMember: boolean }>(
			input.groupId,
			(tx) => {
				requireActiveMember(tx, input.actorUserId);
				if (!input.userId) {
					throw new DoError("INVALID", "Missing user");
				}
				const placeholderRow = tx
					.select({ id: placeholder.id })
					.from(placeholder)
					.where(eq(placeholder.id, input.userId))
					.get();
				if (placeholderRow) {
					throw new DoError(
						"INVALID",
						"Cannot add a placeholder as a real member",
					);
				}
				const current = getMemberRow(tx, input.userId);
				if (current?.status === "active") {
					return {
						data: {
							historyEntryId: "",
							seq: 0,
							alreadyMember: true,
						},
						directoryChanged: false,
					};
				}
				const now = Date.now();
				const revision = allocateRevision(tx);
				const beforeMember: DoMember | null = current
					? rowToDoMember(current)
					: null;
				if (current) {
					tx.update(member)
						.set({
							status: "active",
							joinedAt: now,
							removedAt: null,
							version: revision,
						})
						.where(eq(member.userId, input.userId))
						.run();
				} else {
					tx.insert(member)
						.values({
							userId: input.userId,
							status: "active",
							version: revision,
							joinedAt: now,
							removedAt: null,
						})
						.run();
				}
				const updated = getMemberRow(tx, input.userId);
				if (!updated) throw new Error("Failed to add member");
				const afterMember = rowToDoMember(updated);
				const receipt = appendHistory(tx, {
					actorUserId: input.actorUserId,
					actionType: "member.added",
					entityType: "member",
					entityId: input.userId,
					summary: { userId: input.userId },
					before: { kind: "member.added", member: beforeMember },
					after: { kind: "member.added", member: afterMember },
					createdAt: now,
				});
				return {
					data: { ...receipt, alreadyMember: false },
					directoryChanged: true,
				};
			},
		);
	}

	async removeMember(input: {
		groupId: string;
		actorUserId: string;
		userId: string;
	}): Promise<DoResult<MutationReceipt & { isPlaceholder: boolean }>> {
		return this.mutate<MutationReceipt & { isPlaceholder: boolean }>(
			input.groupId,
			(tx) => {
				requireActiveMember(tx, input.actorUserId);
				if (!input.userId) {
					throw new DoError("INVALID", "Missing user");
				}
				const placeholderRow = tx
					.select()
					.from(placeholder)
					.where(eq(placeholder.id, input.userId))
					.get();
				if (placeholderRow) {
					if (placeholderRow.status === "removed") {
						throw new DoError(
							"CONFLICT",
							"Placeholder has already been removed",
						);
					}
					if (placeholderRow.status === "assigned") {
						throw new DoError(
							"CONFLICT",
							"Placeholder has already been assigned",
						);
					}
					if (placeholderIsReferenced(tx, placeholderRow.id)) {
						throw new DoError(
							"CONFLICT",
							"This person is part of existing transactions. Assign them to a user instead.",
						);
					}
					const now = Date.now();
					const revision = allocateRevision(tx);
					const before = rowToDoPlaceholder(placeholderRow);
					tx.update(placeholder)
						.set({
							status: "removed",
							updatedAt: now,
							version: revision,
						})
						.where(eq(placeholder.id, placeholderRow.id))
						.run();
					const updatedRow = tx
						.select()
						.from(placeholder)
						.where(eq(placeholder.id, placeholderRow.id))
						.get();
					if (!updatedRow) {
						throw new Error("Failed to update placeholder");
					}
					const after = rowToDoPlaceholder(updatedRow);
					const receipt = appendHistory(tx, {
						actorUserId: input.actorUserId,
						actionType: "placeholder.removed",
						entityType: "placeholder",
						entityId: placeholderRow.id,
						summary: { name: placeholderRow.name },
						before: { kind: "placeholder.removed", placeholder: before },
						after: { kind: "placeholder.removed", placeholder: after },
						createdAt: now,
					});
					return {
						data: { ...receipt, isPlaceholder: true },
						directoryChanged: false,
					};
				}

				const current = getMemberRow(tx, input.userId);
				if (!current) {
					throw new DoError("NOT_FOUND", "Member not found");
				}
				if (current.status !== "active") {
					throw new DoError(
						"CONFLICT",
						"Member has already been removed",
					);
				}
				if (countActiveMembers(tx) <= 1) {
					throw new DoError(
						"CONFLICT",
						"Cannot remove the last member of a group",
					);
				}
				const now = Date.now();
				const revision = allocateRevision(tx);
				const before = rowToDoMember(current);
				tx.update(member)
					.set({ status: "removed", removedAt: now, version: revision })
					.where(eq(member.userId, input.userId))
					.run();
				const updated = getMemberRow(tx, input.userId);
				if (!updated) throw new Error("Failed to update member");
				const after = rowToDoMember(updated);
				const receipt = appendHistory(tx, {
					actorUserId: input.actorUserId,
					actionType: "member.removed",
					entityType: "member",
					entityId: input.userId,
					summary: { userId: input.userId },
					before: { kind: "member.removed", member: before },
					after: { kind: "member.removed", member: after },
					createdAt: now,
				});
				return {
					data: { ...receipt, isPlaceholder: false },
					directoryChanged: true,
				};
			},
		);
	}

	async addPlaceholder(input: {
		groupId: string;
		actorUserId: string;
		name: string;
	}): Promise<DoResult<PlaceholderMutationReceipt>> {
		return this.mutate(input.groupId, (tx) => {
			requireActiveMember(tx, input.actorUserId);
			const name = typeof input.name === "string" ? input.name.trim() : "";
			if (name.length === 0) {
				throw new DoError("INVALID", "Name is required");
			}
			if (name.length > 80) {
				throw new DoError("INVALID", "Name is too long");
			}
			const now = Date.now();
			const revision = allocateRevision(tx);
			const id = crypto.randomUUID();
			const target: DoPlaceholder = {
				id,
				name,
				status: "active",
				assignedToUserId: null,
				version: revision,
				createdAt: now,
				updatedAt: now,
			};
			tx.insert(placeholder).values(target).run();
			const receipt = appendHistory(tx, {
				actorUserId: input.actorUserId,
				actionType: "placeholder.created",
				entityType: "placeholder",
				entityId: id,
				summary: { name },
				before: null,
				after: { kind: "placeholder.created", placeholder: target },
				createdAt: now,
			});
			return {
				data: { ...receipt, placeholderId: id },
				directoryChanged: false,
			};
		});
	}

	async assignPlaceholder(input: {
		groupId: string;
		actorUserId: string;
		placeholderId: string;
		targetUserId: string;
	}): Promise<DoResult<MutationReceipt & { addedMember: boolean }>> {
		return this.mutate(input.groupId, (tx) => {
			requireActiveMember(tx, input.actorUserId);
			if (!input.placeholderId || !input.targetUserId) {
				throw new DoError("INVALID", "Missing placeholder or user");
			}
			const placeholderRow = tx
				.select()
				.from(placeholder)
				.where(eq(placeholder.id, input.placeholderId))
				.get();
			if (!placeholderRow) {
				throw new DoError(
					"NOT_FOUND",
					"Placeholder not found in this group",
				);
			}
			if (placeholderRow.status === "assigned") {
				throw new DoError(
					"CONFLICT",
					"Placeholder has already been assigned",
				);
			}
			if (placeholderRow.status === "removed") {
				throw new DoError("CONFLICT", "Placeholder has been removed");
			}
			if (input.targetUserId === input.placeholderId) {
				throw new DoError("INVALID", "Target must be a real user");
			}
			const targetPlaceholder = tx
				.select({ id: placeholder.id })
				.from(placeholder)
				.where(eq(placeholder.id, input.targetUserId))
				.get();
			if (targetPlaceholder) {
				throw new DoError("INVALID", "Target must be a real user");
			}

			const now = Date.now();
			const revision = allocateRevision(tx);
			const beforePlaceholder = rowToDoPlaceholder(placeholderRow);
			const currentTarget = getMemberRow(tx, input.targetUserId);
			const targetWasAlreadyMember =
				currentTarget?.status === "active";
			const targetMemberBefore = currentTarget
				? rowToDoMember(currentTarget)
				: null;
			const addedMember = !targetWasAlreadyMember;
			if (currentTarget) {
				tx.update(member)
					.set({
						status: "active",
						joinedAt: targetWasAlreadyMember
							? currentTarget.joinedAt
							: now,
						removedAt: null,
						version: revision,
					})
					.where(eq(member.userId, input.targetUserId))
					.run();
			} else {
				tx.insert(member)
					.values({
						userId: input.targetUserId,
						status: "active",
						version: revision,
						joinedAt: now,
						removedAt: null,
					})
					.run();
			}
			const updatedTarget = getMemberRow(tx, input.targetUserId);
			if (!updatedTarget) {
				throw new Error("Failed to add member");
			}
			const targetMemberAfter = rowToDoMember(updatedTarget);

			const merge = applyPlaceholderMerge(
				tx,
				input.placeholderId,
				input.targetUserId,
				now,
				() => revision,
			);
			tx.update(placeholder)
				.set({
					status: "assigned",
					assignedToUserId: input.targetUserId,
					updatedAt: now,
					version: revision,
				})
				.where(eq(placeholder.id, input.placeholderId))
				.run();
			const updatedPlaceholderRow = tx
				.select()
				.from(placeholder)
				.where(eq(placeholder.id, input.placeholderId))
				.get();
			if (!updatedPlaceholderRow) {
				throw new Error("Failed to update placeholder");
			}
			const afterPlaceholder =
				rowToDoPlaceholder(updatedPlaceholderRow);

			const beforeSnapshot: PlaceholderAssignedSnapshot = {
				kind: "placeholder.assigned",
				placeholder: beforePlaceholder,
				targetUserId: input.targetUserId,
				targetMember: targetMemberBefore,
				targetWasAlreadyMember,
				addedMember,
				affectedExpenses: merge.modifiedBefore,
				deletedSettlements: merge.deletedSettlements,
			};
			const afterSnapshot: PlaceholderAssignedSnapshot = {
				kind: "placeholder.assigned",
				placeholder: afterPlaceholder,
				targetUserId: input.targetUserId,
				targetMember: targetMemberAfter,
				targetWasAlreadyMember,
				addedMember,
				affectedExpenses: merge.modifiedAfter,
				deletedSettlements: [],
			};
			const receipt = appendHistory(tx, {
				actorUserId: input.actorUserId,
				actionType: "placeholder.assigned",
				entityType: "placeholder",
				entityId: input.placeholderId,
				summary: {
					name: beforePlaceholder.name,
					targetUserId: input.targetUserId,
					modifiedExpenseCount: merge.modifiedAfter.length,
					deletedSettlementCount: merge.deletedSettlements.length,
				},
				before: beforeSnapshot,
				after: afterSnapshot,
				createdAt: now,
			});
			return {
				data: { ...receipt, addedMember },
				directoryChanged: addedMember,
			};
		});
	}

	async undoAction(input: {
		groupId: string;
		actorUserId: string;
		historyEntryId: string;
	}): Promise<DoResult<UndoReceipt>> {
		return this.mutate(input.groupId, (tx) => {
			requireActiveMember(tx, input.actorUserId);
			if (!input.historyEntryId) {
				throw new DoError("INVALID", "Missing history entry");
			}
			const outcome = runUndo(tx, {
				actorUserId: input.actorUserId,
				historyEntryId: input.historyEntryId,
			});
			return {
				data: outcome.receipt,
				directoryChanged: outcome.directoryChanged,
			};
		});
	}

	async alarm(): Promise<void> {
		const metaRow = this.db
			.select()
			.from(groupMeta)
			.where(eq(groupMeta.id, 1))
			.get();
		const ok = await this.syncDirectory(metaRow?.groupId ?? "");
		const meta = this.readDirectorySyncState();
		const stillOutOfSync =
			!ok ||
			(meta !== null &&
				meta.syncedDirectoryVersion < meta.directoryVersion);
		if (stillOutOfSync) {
			await this.setSyncAlarm(
				30_000,
				"alarm-retry",
				metaRow?.groupId,
			);
		} else {
			await this.clearSyncAlarm();
		}
	}
}
