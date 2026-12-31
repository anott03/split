/**
 * Standalone runtime verification for the GroupLedger Durable Object SQL,
 * D1 lazy import/directory sync, undo/redo, and history hydration.
 *
 * Run with: pnpm exec tsx scripts/verify-group-do.ts
 *
 * Uses Node's built-in `node:sqlite` (DatabaseSync) behind two tiny shims:
 *   - D1Shim: minimal D1Database (prepare/bind/all/batch)
 *   - DoStorageShim: minimal DurableObjectStorage (sql.exec/transactionSync)
 * Both shims enforce Cloudflare's 100 bound-parameter limit per statement so
 * chunking bugs fail at runtime.
 */

import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { lazyImportGroupFromD1, syncDirectoryToD1 } from "../src/do/d1-sync";
import { doMigrations } from "../src/do/migrations";
import {
	doSchema,
	expense,
	expenseSplit,
	groupMeta,
	member,
	placeholder,
	type DoDb,
} from "../src/do/schema";
import { DoError, type DoResult } from "../src/do/types";
import { getExpenseWithSplits, runUndo } from "../src/do/undo";
import {
	buildNameMap,
	formatHistoryDateChange,
	hydrateHistoryEntry,
} from "../src/lib/history";
import type { GroupDoEnv, GroupLedger as GroupLedgerType } from "../src/do/group-ledger";

// ---------------------------------------------------------------------------
// Minimal node:sqlite types (not present in @types/node@20)
// ---------------------------------------------------------------------------

interface SqliteStatement {
	all(...params: unknown[]): unknown[];
	get(...params: unknown[]): unknown;
	run(...params: unknown[]): unknown;
	columns(): { name: string }[];
	setReturnArrays(enabled: boolean): void;
}

interface SqliteDatabase {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	close(): void;
}

const MAX_SQL_PARAMETERS = 100;

function normalizeValue(value: unknown): unknown {
	if (value === undefined) return null;
	if (typeof value === "boolean") return value ? 1 : 0;
	return value;
}

function assertParameterLimit(params: readonly unknown[]): void {
	if (params.length > MAX_SQL_PARAMETERS) {
		throw new Error("too many SQL variables");
	}
}

interface QueryResult {
	rows: Record<string, unknown>[];
	raw: unknown[][];
	columns: string[];
}

function runQuery(
	db: SqliteDatabase,
	sql: string,
	params: readonly unknown[],
): QueryResult {
	assertParameterLimit(params);
	const stmt = db.prepare(sql);
	const columns = stmt.columns().map((column) => column.name);
	stmt.setReturnArrays(true);
	const normalized = params.map(normalizeValue);
	const raw = stmt.all(...normalized) as unknown[][];
	const rows = raw.map((values) => {
		const row: Record<string, unknown> = {};
		for (let index = 0; index < columns.length; index += 1) {
			row[columns[index]] = values[index];
		}
		return row;
	});
	return { rows, raw, columns };
}

// ---------------------------------------------------------------------------
// D1Database shim
// ---------------------------------------------------------------------------

interface D1ResultLike {
	results: Record<string, unknown>[];
	success: boolean;
	meta: Record<string, unknown>;
}

class D1StatementShim {
	constructor(
		private readonly db: SqliteDatabase,
		private readonly query: string,
		private readonly params: readonly unknown[] = [],
	) {}

	bind(...values: unknown[]): D1StatementShim {
		const flat =
			values.length === 1 && Array.isArray(values[0])
				? (values[0] as unknown[])
				: values;
		return new D1StatementShim(this.db, this.query, flat);
	}

	private execute(): QueryResult {
		return runQuery(this.db, this.query, this.params);
	}

	async all<T = Record<string, unknown>>(): Promise<{
		results: T[];
		success: boolean;
		meta: Record<string, unknown>;
	}> {
		const result = this.execute();
		return {
			results: result.rows as T[],
			success: true,
			meta: {},
		};
	}

	async first<T = Record<string, unknown>>(
		columnName?: string,
	): Promise<T | null> {
		const result = this.execute();
		const row = result.rows[0];
		if (!row) return null;
		if (columnName !== undefined) {
			return (row[columnName] as T) ?? null;
		}
		return row as T;
	}

	async run(): Promise<{
		success: boolean;
		meta: Record<string, unknown>;
	}> {
		this.execute();
		return { success: true, meta: {} };
	}

	async raw<T = unknown[]>(): Promise<T[]> {
		return this.execute().raw as T[];
	}

	executeAll(): D1ResultLike {
		const result = this.execute();
		return { results: result.rows, success: true, meta: {} };
	}
}

class D1Shim {
	constructor(private readonly db: SqliteDatabase) {}

	prepare(query: string): D1StatementShim {
		return new D1StatementShim(this.db, query);
	}

	async batch(statements: D1StatementShim[]): Promise<D1ResultLike[]> {
		this.db.exec("BEGIN");
		try {
			const results = statements.map((statement) =>
				statement.executeAll(),
			);
			this.db.exec("COMMIT");
			return results;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failures; preserve original error.
			}
			throw error;
		}
	}

	async exec(sql: string): Promise<{ count: number }> {
		this.db.exec(sql);
		return { count: 1 };
	}

	async dump(): Promise<ArrayBuffer> {
		return new ArrayBuffer(0);
	}
}

// ---------------------------------------------------------------------------
// DurableObjectStorage shim
// ---------------------------------------------------------------------------

interface RawCursorLike {
	toArray(): unknown[][];
	[Symbol.iterator](): Iterator<unknown[]>;
}

class SqlCursorShim {
	private index = 0;

	constructor(
		private readonly rows: Record<string, unknown>[],
		private readonly rawRows: unknown[][],
		readonly columnNames: string[],
	) {}

	next(): IteratorResult<Record<string, unknown>> {
		if (this.index >= this.rows.length) {
			return { value: undefined, done: true };
		}
		const value = this.rows[this.index];
		this.index += 1;
		return { value, done: false };
	}

	[Symbol.iterator](): Iterator<Record<string, unknown>> {
		return this;
	}

	toArray(): Record<string, unknown>[] {
		return this.rows.slice();
	}

	one(): Record<string, unknown> {
		if (this.rows.length !== 1) {
			throw new Error(
				`Expected exactly one row, got ${this.rows.length}`,
			);
		}
		return this.rows[0];
	}

	raw(): RawCursorLike {
		const rawRows = this.rawRows;
		return {
			toArray: () => rawRows.slice(),
			[Symbol.iterator]: () => rawRows.slice()[Symbol.iterator](),
		};
	}
}

class DoStorageShim {
	readonly sql: {
		exec: (query: string, ...params: unknown[]) => SqlCursorShim;
	};
	private txDepth = 0;
	private alarmAt: number | null = null;

	constructor(private readonly db: SqliteDatabase) {
		this.sql = {
			exec: (query: string, ...params: unknown[]) => {
				const flat =
					params.length === 1 && Array.isArray(params[0])
						? (params[0] as unknown[])
						: params;
				const result = runQuery(this.db, query, flat);
				return new SqlCursorShim(
					result.rows,
					result.raw,
					result.columns,
				);
			},
		};
	}

	transactionSync<T>(fn: () => T): T {
		const depth = this.txDepth;
		const savepoint = `do_sp_${depth}`;
		if (depth === 0) {
			this.db.exec("BEGIN");
		} else {
			this.db.exec(`SAVEPOINT ${savepoint}`);
		}
		this.txDepth += 1;
		try {
			const result = fn();
			this.txDepth -= 1;
			if (depth === 0) {
				this.db.exec("COMMIT");
			} else {
				this.db.exec(`RELEASE ${savepoint}`);
			}
			return result;
		} catch (error) {
			this.txDepth -= 1;
			try {
				if (depth === 0) {
					this.db.exec("ROLLBACK");
				} else {
					this.db.exec(`ROLLBACK TO ${savepoint}`);
					this.db.exec(`RELEASE ${savepoint}`);
				}
			} catch {
				// Ignore rollback failures; preserve original error.
			}
			throw error;
		}
	}

	async setAlarm(scheduledTime: number | Date): Promise<void> {
		this.alarmAt =
			scheduledTime instanceof Date
				? scheduledTime.getTime()
				: scheduledTime;
	}

	async deleteAlarm(): Promise<void> {
		this.alarmAt = null;
	}

	async getAlarm(): Promise<number | null> {
		return this.alarmAt;
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assert(
	condition: unknown,
	message: string,
): asserts condition {
	if (!condition) {
		throw new Error(`Assertion failed: ${message}`);
	}
}

function expectOk<T>(result: DoResult<T>, label: string): T {
	if (!result.ok) {
		throw new Error(
			`Expected ok for ${label}, got ${result.code}: ${result.error}`,
		);
	}
	return result.data;
}

function expectConflict(
	fn: () => unknown,
	label: string,
): void {
	let thrown: unknown;
	try {
		fn();
	} catch (error) {
		thrown = error;
	}
	assert(thrown instanceof DoError, `${label} must throw DoError`);
	assert(
		thrown.code === "CONFLICT",
		`${label} must throw DoError CONFLICT, got ${thrown.code}: ${thrown.message}`,
	);
}

function registerCloudflareWorkersShim(): void {
	const registerHooks = (
		nodeModule as unknown as {
			registerHooks?: (hooks: unknown) => void;
		}
	).registerHooks;
	if (!registerHooks) {
		throw new Error("node:module registerHooks is required");
	}
	const shimSource = `
export class DurableObject {
	constructor(ctx, env) {
		this.ctx = ctx;
		this.env = env;
	}
}
`;
	registerHooks({
		resolve(
			specifier: string,
			context: unknown,
			nextResolve: (specifier: string, context: unknown) => unknown,
		) {
			if (specifier === "cloudflare:workers") {
				return { url: "cloudflare-workers-shim:", shortCircuit: true };
			}
			return nextResolve(specifier, context);
		},
		load(
			url: string,
			context: unknown,
			nextLoad: (url: string, context: unknown) => unknown,
		) {
			if (url === "cloudflare-workers-shim:") {
				return {
					format: "module",
					source: shimSource,
					shortCircuit: true,
				};
			}
			return nextLoad(url, context);
		},
	});
}

async function main(): Promise<void> {
	const sqliteSpecifier: string = "node:sqlite";
	const sqliteModule = (await import(sqliteSpecifier)) as {
		DatabaseSync: new (location: string) => SqliteDatabase;
	};
	const { DatabaseSync } = sqliteModule;

	const rootDir = process.cwd();
	const groupId = "group_weekend_trip";
	const alice = "user_dev_alice";
	const bob = "user_dev_bob";
	const charlie = "user_dev_charlie";

	// -----------------------------------------------------------------------
	// Set up D1 with migrations + local seed data
	// -----------------------------------------------------------------------
	const d1Raw = new DatabaseSync(":memory:");
	d1Raw.exec("PRAGMA foreign_keys = ON;");
	for (const migrationFile of [
		"0000_baseline.sql",
		"0001_drop_better_auth_tables.sql",
		"0002_placeholder_members.sql",
		"0003_pending_email.sql",
		"0004_group_directory_version.sql",
	]) {
		const sqlText = readFileSync(
			path.join(rootDir, "drizzle", migrationFile),
			"utf8",
		);
		d1Raw.exec(sqlText);
	}
	d1Raw.exec(
		readFileSync(
			path.join(rootDir, "scripts", "seed-local-dev.sql"),
			"utf8",
		),
	);
	const d1 = new D1Shim(d1Raw) as unknown as D1Database;

	// -----------------------------------------------------------------------
	// Scenario 1: Finding #1 — Seeded D1 -> DO lazy import
	// -----------------------------------------------------------------------
	{
		const doRaw = new DatabaseSync(":memory:");
		doRaw.exec("PRAGMA foreign_keys = ON;");
		const doStorage = new DoStorageShim(doRaw);
		const doDb = drizzle(
			doStorage as unknown as DurableObjectStorage,
			{ schema: doSchema },
		) as unknown as DoDb;
		await migrate(doDb, doMigrations);

		const imported = await lazyImportGroupFromD1(
			d1,
			doDb,
			doStorage as unknown as DurableObjectStorage,
			groupId,
		);
		assert(imported === true, "first lazy import must return true");

		const meta = doDb
			.select()
			.from(groupMeta)
			.where(eq(groupMeta.id, 1))
			.get();
		assert(meta !== undefined, "group_meta must be imported");
		assert(meta.groupId === groupId, "imported group id");
		assert(meta.name === "Weekend Trip", "imported group name");

		const activeMembers = doDb
			.select()
			.from(member)
			.where(eq(member.status, "active"))
			.all();
		assert(
			activeMembers.length === 3,
			`expected 3 active members, got ${activeMembers.length}`,
		);
		assert(
			new Set(activeMembers.map((row) => row.userId)).size === 3,
			"three distinct active members",
		);

		const expenses = doDb.select().from(expense).all();
		assert(expenses.length === 1, "expected 1 imported expense");
		assert(
			expenses[0].description === "Cabin rental",
			"imported expense description",
		);
		assert(
			expenses[0].amountCents === 9000,
			"imported expense amount 9000",
		);

		const splits = doDb.select().from(expenseSplit).all();
		assert(splits.length === 3, "expected 3 imported splits");
		for (const split of splits) {
			assert(
				split.amountCents === 3000,
				`split amount must be 3000, got ${split.amountCents}`,
			);
		}

		const secondImport = await lazyImportGroupFromD1(
			d1,
			doDb,
			doStorage as unknown as DurableObjectStorage,
			groupId,
		);
		assert(secondImport === false, "second lazy import must be idempotent");
		assert(
			doDb.select().from(member).all().length === 3,
			"idempotent import did not duplicate members",
		);
		assert(
			doDb.select().from(expense).all().length === 1,
			"idempotent import did not duplicate expenses",
		);
		assert(
			doDb.select().from(expenseSplit).all().length === 3,
			"idempotent import did not duplicate splits",
		);

		console.log(
			"Scenario 1 PASS: seeded D1 -> DO lazy import (3 members, 1 expense, 3 splits, idempotent)",
		);
	}

	// -----------------------------------------------------------------------
	// Shared DO state for scenarios 2-6
	// -----------------------------------------------------------------------
	const doRaw = new DatabaseSync(":memory:");
	doRaw.exec("PRAGMA foreign_keys = ON;");
	const doStorage = new DoStorageShim(doRaw);
	const doDb = drizzle(doStorage as unknown as DurableObjectStorage, {
		schema: doSchema,
	}) as unknown as DoDb;
	await migrate(doDb, doMigrations);
	assert(
		await lazyImportGroupFromD1(
			d1,
			doDb,
			doStorage as unknown as DurableObjectStorage,
			groupId,
		),
		"shared DO lazy import",
	);

	// -----------------------------------------------------------------------
	// Scenario 2: Findings #3 & #6 — Guarded D1 directory sync + >100 members
	// -----------------------------------------------------------------------
	{
		const now = Date.now();
		const extraMemberCount = 105;
		const extraUserIds: string[] = [];
		for (let index = 0; index < extraMemberCount; index += 1) {
			const userId = `user_extra_${index.toString().padStart(3, "0")}`;
			extraUserIds.push(userId);
			doDb
				.insert(member)
				.values({
					userId,
					status: "active",
					version: 0,
					joinedAt: now,
					removedAt: null,
				})
				.run();
			d1Raw
				.prepare(
					`INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
					VALUES (?, ?, ?, 1, ?, ?)`,
				)
				.all(
					userId,
					`Extra ${index}`,
					`extra${index}@example.com`,
					Math.floor(now / 1000),
					Math.floor(now / 1000),
				);
		}
		doDb
			.update(groupMeta)
			.set({ directoryVersion: 2, updatedAt: now })
			.where(eq(groupMeta.id, 1))
			.run();

		const synced = await syncDirectoryToD1(d1, doDb);
		assert(synced === true, "syncDirectoryToD1 must succeed for >100 members");

		const d1Group = d1Raw
			.prepare(
				"SELECT name, directory_version FROM app_group WHERE id = ?",
			)
			.get(groupId) as
			| { name: string; directory_version: number }
			| undefined;
		assert(d1Group !== undefined, "D1 app_group exists");
		assert(
			d1Group.directory_version === 2,
			`D1 directory_version must be 2, got ${d1Group.directory_version}`,
		);

		const d1Members = d1Raw
			.prepare(
				"SELECT user_id FROM group_member WHERE group_id = ?",
			)
			.all(groupId) as { user_id: string }[];
		const d1MemberIds = new Set(d1Members.map((row) => row.user_id));
		assert(
			d1Members.length === 3 + extraMemberCount,
			`D1 should have ${3 + extraMemberCount} members, got ${d1Members.length}`,
		);
		for (const userId of extraUserIds) {
			assert(
				d1MemberIds.has(userId),
				`extra member ${userId} must sync to D1`,
			);
		}
		assert(
			d1MemberIds.has(alice) &&
				d1MemberIds.has(bob) &&
				d1MemberIds.has(charlie),
			"seeded members must remain in D1 after sync",
		);

		// Stale batch race: D1 is already at directory_version 5 with only Alice.
		d1Raw
			.prepare(
				"UPDATE app_group SET directory_version = 5 WHERE id = ?",
			)
			.run(groupId);
		d1Raw
			.prepare("DELETE FROM group_member WHERE group_id = ?")
			.run(groupId);
		d1Raw
			.prepare(
				`INSERT INTO group_member (id, group_id, user_id, joined_at)
				VALUES (?, ?, ?, ?)`,
			)
			.run(
				"member_weekend_trip_alice",
				groupId,
				alice,
				Math.floor(now / 1000),
			);

		// Stale DO state: directory_version 3, not yet marked synced.
		doDb
			.update(groupMeta)
			.set({
				directoryVersion: 3,
				syncedDirectoryVersion: 2,
				updatedAt: now,
			})
			.where(eq(groupMeta.id, 1))
			.run();
		const staleSync = await syncDirectoryToD1(d1, doDb);
		assert(staleSync === true, "stale syncDirectoryToD1 call completes");

		const d1GroupAfterStale = d1Raw
			.prepare(
				"SELECT directory_version FROM app_group WHERE id = ?",
			)
			.get(groupId) as { directory_version: number };
		assert(
			d1GroupAfterStale.directory_version === 5,
			`D1 directory_version must stay 5 after stale sync, got ${d1GroupAfterStale.directory_version}`,
		);
		const d1MembersAfterStale = d1Raw
			.prepare(
				"SELECT user_id FROM group_member WHERE group_id = ?",
			)
			.all(groupId) as { user_id: string }[];
		assert(
			d1MembersAfterStale.length === 1 &&
				d1MembersAfterStale[0].user_id === alice,
			"D1 group_member must not be overwritten by stale sync",
		);

		console.log(
			"Scenario 2 PASS: guarded D1 directory sync (108 members synced, stale version 3 ignored against D1 version 5)",
		);
	}

	// -----------------------------------------------------------------------
	// Build the real GroupLedger for scenarios 3-6
	// -----------------------------------------------------------------------
	registerCloudflareWorkersShim();
	const ledgerModulePath = path.join(
		rootDir,
		"src",
		"do",
		"group-ledger.ts",
	);
	const ledgerModule = (await import(ledgerModulePath)) as {
		GroupLedger: typeof GroupLedgerType;
	};
	const ledgerCtx = {
		storage: doStorage,
		blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
	};
	const ledger = new ledgerModule.GroupLedger(
		ledgerCtx as unknown as DurableObjectState,
		{
			DB: d1,
			GROUP_LEDGER: {} as unknown as GroupDoEnv["GROUP_LEDGER"],
		},
	);
	await Promise.resolve();

	// -----------------------------------------------------------------------
	// Scenario 3: Finding #4 — ABA membership blocking
	// -----------------------------------------------------------------------
	{
		const remove1 = expectOk(
			await ledger.removeMember({
				groupId,
				actorUserId: alice,
				userId: bob,
			}),
			"remove bob #1",
		);
		const add2 = expectOk(
			await ledger.addMember({
				groupId,
				actorUserId: alice,
				userId: bob,
			}),
			"add bob #2",
		);
		assert(add2.alreadyMember === false, "add bob #2 adds a member");
		const remove3 = expectOk(
			await ledger.removeMember({
				groupId,
				actorUserId: alice,
				userId: bob,
			}),
			"remove bob #3",
		);

		const bobAfterRemove3 = doDb
			.select()
			.from(member)
			.where(eq(member.userId, bob))
			.get();
		assert(
			bobAfterRemove3?.status === "removed",
			"bob must be removed after #3",
		);

		// Undoing the first removal out of order must detect the ABA cycle.
		expectConflict(
			() =>
				runUndo(doDb, {
					actorUserId: alice,
					historyEntryId: remove1.historyEntryId,
				}),
			"runUndo on first removal (#1)",
		);

		expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: remove3.historyEntryId,
			}),
			"undo remove bob #3",
		);
		assert(
			doDb.select().from(member).where(eq(member.userId, bob)).get()
				?.status === "active",
			"bob active after undoing #3",
		);

		expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: add2.historyEntryId,
			}),
			"undo add bob #2",
		);
		assert(
			doDb.select().from(member).where(eq(member.userId, bob)).get()
				?.status === "removed",
			"bob removed after undoing #2",
		);

		expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: remove1.historyEntryId,
			}),
			"undo remove bob #1",
		);
		const bobRestored = doDb
			.select()
			.from(member)
			.where(eq(member.userId, bob))
			.get();
		assert(
			bobRestored?.status === "active",
			"bob active after LIFO undo #3 -> #2 -> #1",
		);

		console.log(
			"Scenario 3 PASS: ABA membership blocking (out-of-order undo CONFLICT, LIFO undo restores bob)",
		);
	}

	// -----------------------------------------------------------------------
	// Scenario 4: Finding #5 — Sequential expense undo/redo + divergent edit
	// -----------------------------------------------------------------------
	{
		const date1 = Date.UTC(2026, 0, 15);
		const date2 = Date.UTC(2026, 1, 20);

		const createReceipt = expectOk(
			await ledger.createExpense({
				groupId,
				actorUserId: alice,
				description: "Road trip",
				amountCents: 3000,
				paidById: alice,
				transactionDateMs: date1,
				splits: [
					{ participantId: alice, amountCents: 1500 },
					{ participantId: bob, amountCents: 1500 },
				],
			}),
			"create expense E (#1)",
		);
		const expenseId = createReceipt.expenseId;

		const updateReceipt = expectOk(
			await ledger.updateExpense({
				groupId,
				actorUserId: alice,
				expenseId,
				description: "Road trip edited",
				amountCents: 4000,
				paidById: alice,
				transactionDateMs: date2,
				splits: [
					{ participantId: alice, amountCents: 1000 },
					{ participantId: bob, amountCents: 3000 },
				],
			}),
			"edit expense E (#2)",
		);
		assert(
			getExpenseWithSplits(doDb, expenseId)?.description ===
				"Road trip edited",
			"E edited after #2",
		);

		const undoUpdateReceipt = expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: updateReceipt.historyEntryId,
			}),
			"undo edit E (#3)",
		);
		let current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current?.description === "Road trip" &&
				current.amountCents === 3000 &&
				current.createdAt === date1,
			"E restored to original after undo #2",
		);

		const undoCreateReceipt = expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: createReceipt.historyEntryId,
			}),
			"undo create E (#4)",
		);
		assert(
			getExpenseWithSplits(doDb, expenseId) === null,
			"E deleted after undo #1",
		);

		const redoCreateReceipt = expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: undoCreateReceipt.historyEntryId,
			}),
			"redo create E (#5)",
		);
		current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current?.description === "Road trip" && current.amountCents === 3000,
			"E re-created original after redo #1",
		);

		const redoUpdateReceipt = expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: undoUpdateReceipt.historyEntryId,
			}),
			"redo edit E (#6)",
		);
		current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current?.description === "Road trip edited" &&
				current.amountCents === 4000 &&
				current.createdAt === date2,
			"E back to edited state after redo #2",
		);
		assert(
			redoCreateReceipt.seq > 0,
			"redo create receipt has a seq",
		);

		const undoRedoUpdateReceipt = expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: redoUpdateReceipt.historyEntryId,
			}),
			"undo redo edit E (#7)",
		);
		current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current?.description === "Road trip" && current.amountCents === 3000,
			"E restored to original after undo #7",
		);

		// New divergent edit (#8).
		const divergentReceipt = expectOk(
			await ledger.updateExpense({
				groupId,
				actorUserId: alice,
				expenseId,
				description: "Divergent edit",
				amountCents: 5000,
				paidById: bob,
				transactionDateMs: date2,
				splits: [
					{ participantId: alice, amountCents: 2500 },
					{ participantId: bob, amountCents: 2500 },
				],
			}),
			"divergent edit E (#8)",
		);
		assert(divergentReceipt.expenseId === expenseId, "divergent edit id");

		// Undoing #1 is blocked because it was already undone by #4.
		expectConflict(
			() =>
				runUndo(doDb, {
					actorUserId: alice,
					historyEntryId: createReceipt.historyEntryId,
				}),
			"undo #1 after divergent edit",
		);
		// Undoing #6 is blocked because #7 already undid it.
		expectConflict(
			() =>
				runUndo(doDb, {
					actorUserId: alice,
					historyEntryId: redoUpdateReceipt.historyEntryId,
				}),
			"undo #6 after divergent edit",
		);
		// Redoing #6 (undoing #7) is blocked by the divergent expense version.
		expectConflict(
			() =>
				runUndo(doDb, {
					actorUserId: alice,
					historyEntryId: undoRedoUpdateReceipt.historyEntryId,
				}),
			"redo #6 after divergent edit",
		);

		console.log(
			"Scenario 4 PASS: sequential expense undo/redo + divergent edit blocking",
		);
	}

	// -----------------------------------------------------------------------
	// Scenario 5: Finding #6 — 30-person expense under 100-variable limit
	// -----------------------------------------------------------------------
	{
		const activeMembers = doDb
			.select({ userId: member.userId })
			.from(member)
			.where(eq(member.status, "active"))
			.all();
		assert(
			activeMembers.length >= 30,
			"need at least 30 active members for scenario 5",
		);
		const participants = activeMembers
			.slice(0, 30)
			.map((row) => row.userId);
		const splits30 = participants.map((participantId) => ({
			participantId,
			amountCents: 100,
		}));
		const createReceipt = expectOk(
			await ledger.createExpense({
				groupId,
				actorUserId: alice,
				description: "30-person dinner",
				amountCents: 3000,
				paidById: alice,
				transactionDateMs: Date.UTC(2026, 2, 1),
				splits: splits30,
			}),
			"create 30-split expense",
		);
		const expenseId = createReceipt.expenseId;
		let current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current !== null && current.splits.length === 30,
			"30 splits inserted",
		);

		const updatedSplits30 = participants.map((participantId, index) => ({
			participantId,
			amountCents: index < 10 ? 200 : 50,
		}));
		expectOk(
			await ledger.updateExpense({
				groupId,
				actorUserId: alice,
				expenseId,
				description: "30-person dinner updated",
				amountCents: 3000,
				paidById: alice,
				transactionDateMs: Date.UTC(2026, 2, 2),
				splits: updatedSplits30,
			}),
			"update 30-split expense",
		);
		current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current !== null && current.splits.length === 30,
			"30 splits replaced on update",
		);
		assert(
			current.splits.filter((split) => split.amountCents === 200)
				.length === 10,
			"updated split amounts present",
		);

		const deleteReceipt = expectOk(
			await ledger.deleteTransaction({
				groupId,
				actorUserId: alice,
				kind: "expense",
				expenseId,
			}),
			"delete 30-split expense",
		);
		assert(
			getExpenseWithSplits(doDb, expenseId) === null,
			"30-split expense deleted",
		);

		expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: deleteReceipt.historyEntryId,
			}),
			"undo delete 30-split expense",
		);
		current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current !== null && current.splits.length === 30,
			"30 splits restored by undo delete",
		);

		console.log(
			"Scenario 5 PASS: 30-split expense create/update/delete/undo under 100-variable limit",
		);
	}

	// -----------------------------------------------------------------------
	// Scenario 6: Placeholder assign -> undo -> redo + conflict blocking
	// -----------------------------------------------------------------------
	{
		const placeholderReceipt = expectOk(
			await ledger.addPlaceholder({
				groupId,
				actorUserId: alice,
				name: "Dana",
			}),
			"add placeholder Dana",
		);
		const placeholderId = placeholderReceipt.placeholderId;
		const expenseReceipt = expectOk(
			await ledger.createExpense({
				groupId,
				actorUserId: alice,
				description: "Team lunch",
				amountCents: 2000,
				paidById: alice,
				transactionDateMs: Date.UTC(2026, 3, 1),
				splits: [
					{ participantId: alice, amountCents: 1000 },
					{ participantId: placeholderId, amountCents: 1000 },
				],
			}),
			"create expense with placeholder",
		);
		const expenseId = expenseReceipt.expenseId;
		const preMergeExpense = getExpenseWithSplits(doDb, expenseId);
		assert(preMergeExpense !== null, "expense with placeholder exists");

		const assignReceipt = expectOk(
			await ledger.assignPlaceholder({
				groupId,
				actorUserId: alice,
				placeholderId,
				targetUserId: charlie,
			}),
			"assign placeholder to charlie",
		);
		let placeholderRow = doDb
			.select()
			.from(placeholder)
			.where(eq(placeholder.id, placeholderId))
			.get();
		assert(
			placeholderRow?.status === "assigned" &&
				placeholderRow.assignedToUserId === charlie,
			"placeholder assigned to charlie",
		);
		let current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current !== null &&
				current.splits.some(
					(split) =>
						split.participantId === charlie &&
						split.amountCents === 1000,
				) &&
				!current.splits.some(
					(split) => split.participantId === placeholderId,
				),
			"expense merged into charlie",
		);

		const undoAssignReceipt = expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: assignReceipt.historyEntryId,
			}),
			"undo placeholder assignment",
		);
		placeholderRow = doDb
			.select()
			.from(placeholder)
			.where(eq(placeholder.id, placeholderId))
			.get();
		assert(
			placeholderRow?.status === "active" &&
				placeholderRow.assignedToUserId === null,
			"placeholder active again after undo assignment",
		);
		current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current !== null &&
				current.splits.some(
					(split) =>
						split.participantId === placeholderId &&
						split.amountCents === 1000,
				) &&
				!current.splits.some(
					(split) => split.participantId === charlie,
				),
			"expense reverted to placeholder after undo assignment",
		);
		assert(
			current.version === preMergeExpense.version,
			"expense version restored after undo assignment",
		);

		const redoAssignReceipt = expectOk(
			await ledger.undoAction({
				groupId,
				actorUserId: alice,
				historyEntryId: undoAssignReceipt.historyEntryId,
			}),
			"redo placeholder assignment",
		);
		placeholderRow = doDb
			.select()
			.from(placeholder)
			.where(eq(placeholder.id, placeholderId))
			.get();
		assert(
			placeholderRow?.status === "assigned" &&
				placeholderRow.assignedToUserId === charlie,
			"placeholder assigned again after redo",
		);
		current = getExpenseWithSplits(doDb, expenseId);
		assert(
			current !== null &&
				current.splits.some(
					(split) =>
						split.participantId === charlie &&
						split.amountCents === 1000,
				),
			"expense merged into charlie after redo",
		);

		// Divergent edit blocks undoing the redo.
		expectOk(
			await ledger.updateExpense({
				groupId,
				actorUserId: alice,
				expenseId,
				description: "Team lunch edited",
				amountCents: 2000,
				paidById: alice,
				transactionDateMs: Date.UTC(2026, 3, 2),
				splits: [
					{ participantId: alice, amountCents: 500 },
					{ participantId: bob, amountCents: 1500 },
				],
			}),
			"divergent edit after placeholder redo",
		);
		expectConflict(
			() =>
				runUndo(doDb, {
					actorUserId: alice,
					historyEntryId: redoAssignReceipt.historyEntryId,
				}),
			"undo placeholder redo after divergent expense edit",
		);
		expectConflict(
			() =>
				runUndo(doDb, {
					actorUserId: alice,
					historyEntryId: assignReceipt.historyEntryId,
				}),
			"undo original placeholder assignment after redo",
		);

		// Verify partial placeholder-assignment undo is rejected cleanly when
		// the newly added member has become the sole remaining active member.
		{
			const soloRaw = new DatabaseSync(":memory:");
			soloRaw.exec("PRAGMA foreign_keys = ON;");
			const soloStorage = new DoStorageShim(soloRaw);
			const soloDb = drizzle(
				soloStorage as unknown as DurableObjectStorage,
				{ schema: doSchema },
			);
			await migrate(soloDb, doMigrations);
			const soloCtx = {
				storage: soloStorage,
				blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
			};
			const soloLedger = new ledgerModule.GroupLedger(
				soloCtx as unknown as DurableObjectState,
				{
					DB: d1,
					GROUP_LEDGER: {} as unknown as GroupDoEnv["GROUP_LEDGER"],
				},
			);
			await Promise.resolve();
			const soloGroupId = "group_solo_placeholder_undo";
			expectOk(
				await soloLedger.initGroup({
					groupId: soloGroupId,
					name: "Solo Undo Test",
					createdByUserId: alice,
					memberUserIds: [alice],
				}),
				"initGroup solo",
			);
			const ph = expectOk(
				await soloLedger.addPlaceholder({
					groupId: soloGroupId,
					actorUserId: alice,
					name: "Temp Guest",
				}),
				"addPlaceholder solo",
			);
			const assign = expectOk(
				await soloLedger.assignPlaceholder({
					groupId: soloGroupId,
					actorUserId: alice,
					placeholderId: ph.placeholderId,
					targetUserId: bob,
				}),
				"assignPlaceholder solo (adds bob)",
			);
			expectOk(
				await soloLedger.removeMember({
					groupId: soloGroupId,
					actorUserId: bob,
					userId: alice,
				}),
				"remove alice leaving bob as sole active member",
			);
			const undoSolo = await soloLedger.undoAction({
				groupId: soloGroupId,
				actorUserId: bob,
				historyEntryId: assign.historyEntryId,
			});
			assert(
				!undoSolo.ok && undoSolo.code === "CONFLICT",
				`expected CONFLICT when undoing placeholder assign would remove sole active member, got ${JSON.stringify(undoSolo)}`,
			);
			const phRow = soloDb
				.select()
				.from(placeholder)
				.where(eq(placeholder.id, ph.placeholderId))
				.get();
			assert(
				phRow?.status === "assigned",
				"placeholder must remain assigned after rejected undo (no partial mutation)",
			);
			soloRaw.close();
		}

		console.log(
			"Scenario 6 PASS: placeholder assign -> undo -> redo + conflict blocking (incl. last-member guard)",
		);
	}

	// -----------------------------------------------------------------------
	// Scenario 7: Findings #7 & #8 — History hydration labels & edit diffs
	// -----------------------------------------------------------------------
	{
		const names = buildNameMap(
			[
				{ id: alice, name: "Alice" },
				{ id: bob, name: "Bob" },
				{ id: charlie, name: "Charlie" },
			],
			[{ id: "placeholder_dana", name: "Dana" }],
		);
		const now = Date.UTC(2026, 4, 1);

		const normalEntry = {
			seq: 1,
			id: "hist-normal",
			actorUserId: alice,
			actionType: "expense.created" as const,
			entityType: "expense" as const,
			entityId: "exp-1",
			summary: {
				description: "Coffee",
				amountCents: 1200,
				paidById: alice,
				splitCount: 2,
			},
			revertsSeq: null,
			revertedBySeq: null,
			createdAt: now,
		};
		const hydratedNormal = hydrateHistoryEntry(normalEntry, names);
		assert(
			hydratedNormal.entryKind === "action",
			`normal entryKind action, got ${hydratedNormal.entryKind}`,
		);
		assert(
			hydratedNormal.nextAction === "undo",
			`normal nextAction undo, got ${hydratedNormal.nextAction}`,
		);
		assert(
			hydratedNormal.label.includes("Coffee") &&
				hydratedNormal.label.includes("$12.00"),
			"normal label includes description and amount",
		);
		assert(
			hydratedNormal.detail?.includes("Alice") === true,
			"normal detail includes payer name",
		);

		const undoEntry = {
			seq: 2,
			id: "hist-undo",
			actorUserId: alice,
			actionType: "undo" as const,
			entityType: "expense" as const,
			entityId: "exp-1",
			summary: {
				undoneSeq: 1,
				undoneActionType: "expense.created",
				undoneEntityType: "expense",
				undoneSummary: normalEntry.summary,
			},
			revertsSeq: 1,
			revertedBySeq: null,
			createdAt: now,
		};
		const hydratedUndo = hydrateHistoryEntry(undoEntry, names);
		assert(
			hydratedUndo.entryKind === "undo",
			`undo entryKind undo, got ${hydratedUndo.entryKind}`,
		);
		assert(
			hydratedUndo.nextAction === "redo",
			`undo nextAction redo, got ${hydratedUndo.nextAction}`,
		);
		assert(
			hydratedUndo.label.startsWith("undid: "),
			`undo label starts with "undid: ", got ${hydratedUndo.label}`,
		);

		const redoEntry = {
			seq: 3,
			id: "hist-redo",
			actorUserId: alice,
			actionType: "undo" as const,
			entityType: "expense" as const,
			entityId: "exp-1",
			summary: {
				undoneSeq: 2,
				undoneActionType: "undo",
				undoneEntityType: "expense",
				undoneSummary: undoEntry.summary,
			},
			revertsSeq: 2,
			revertedBySeq: null,
			createdAt: now,
		};
		const hydratedRedo = hydrateHistoryEntry(redoEntry, names);
		assert(
			hydratedRedo.entryKind === "redo",
			`redo entryKind redo, got ${hydratedRedo.entryKind}`,
		);
		assert(
			hydratedRedo.nextAction === "undo",
			`redo nextAction undo, got ${hydratedRedo.nextAction}`,
		);
		assert(
			hydratedRedo.label.startsWith("redid: "),
			`redo label starts with "redid: ", got ${hydratedRedo.label}`,
		);

		const editEntry = {
			seq: 4,
			id: "hist-edit",
			actorUserId: alice,
			actionType: "expense.updated" as const,
			entityType: "expense" as const,
			entityId: "exp-1",
			summary: {
				description: "Dinner",
				amountCents: 3000,
				paidById: alice,
				splitCount: 2,
				previousDescription: "Dinner",
				previousAmountCents: 3000,
				previousPaidById: alice,
				previousSplitCount: 2,
				transactionDateMs: new Date(2026, 1, 20, 12, 0).getTime(),
				previousTransactionDateMs: new Date(2026, 0, 15, 12, 0).getTime(),
				splitChanges: [
					{
						participantId: bob,
						previousCents: 1000,
						nextCents: 2000,
					},
					{
						participantId: charlie,
						previousCents: null,
						nextCents: -500,
					},
				],
			},
			revertsSeq: null,
			revertedBySeq: null,
			createdAt: now,
		};
		const hydratedEdit = hydrateHistoryEntry(editEntry, names);
		assert(
			hydratedEdit.dateChange !== null,
			"edit entry populates structured dateChange",
		);
		const formattedDateChange = formatHistoryDateChange(
			hydratedEdit.dateChange!,
		);
		assert(
			formattedDateChange === "date: Jan 15, 2026 → Feb 20, 2026",
			`dateChange formats in local time, got ${formattedDateChange}`,
		);
		assert(
			hydratedEdit.detail?.includes(
				"splits: Bob $10.00 → $20.00, Charlie added (-$5.00)",
			) === true,
			`edit detail includes splits diff and clean negative refund wording, got ${hydratedEdit.detail}`,
		);

		console.log(
			"Scenario 7 PASS: history hydration labels (action/undo/redo) + local date & refund split diffs",
		);
	}

	d1Raw.close();
	doRaw.close();
	console.log("ALL 7 SCENARIOS PASSED");
}

main().catch((error) => {
	console.error("VERIFICATION FAILED");
	console.error(error);
	process.exitCode = 1;
});
