import { and, asc, eq, lt } from "drizzle-orm";
import {
	expense,
	expenseSplit,
	groupMeta,
	member,
	placeholder,
	type DoDb,
} from "./schema";

interface D1GroupRow {
	id: string;
	name: string;
	createdByUserId: string;
	createdAt: number | string;
	updatedAt: number | string;
}

interface D1MemberRow {
	userId: string;
	joinedAt: number | string;
}

interface D1PlaceholderRow {
	id: string;
	name: string;
	createdAt: number | string;
	updatedAt: number | string;
}

interface D1ExpenseRow {
	id: string;
	kind: string;
	description: string;
	amountCents: number;
	paidById: string;
	createdAt: number | string;
	updatedAt: number | string;
}

interface D1ExpenseSplitRow {
	id: string;
	expenseId: string;
	participantId: string;
	amountCents: number;
}

/**
 * D1 stores Drizzle `mode: "timestamp"` columns as Unix seconds; DO SQLite
 * stores epoch milliseconds. Accept either safely.
 */
function toMs(value: number | string | null | undefined): number {
	const numeric = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(numeric)) return 0;
	return numeric < 1e12 ? numeric * 1000 : numeric;
}

/**
 * Lazily imports a group's group-local state from central D1 into this
 * Durable Object. Idempotent: if `group_meta` already exists, nothing is
 * written and `false` is returned.
 */
export async function lazyImportGroupFromD1(
	d1: D1Database,
	doDb: DoDb,
	storage: DurableObjectStorage,
	groupId: string,
): Promise<boolean> {
	const [
		groupResult,
		memberResult,
		placeholderResult,
		expenseResult,
		splitResult,
	] = await Promise.all([
		d1
			.prepare(
				`SELECT id, name, created_by_user_id AS createdByUserId,
					created_at AS createdAt, updated_at AS updatedAt
				FROM app_group WHERE id = ? LIMIT 1`,
			)
			.bind(groupId)
			.all<D1GroupRow>(),
		d1
			.prepare(
				`SELECT gm.user_id AS userId, gm.joined_at AS joinedAt
				FROM group_member gm
				INNER JOIN user u ON u.id = gm.user_id
				WHERE gm.group_id = ? AND u.placeholder_group_id IS NULL`,
			)
			.bind(groupId)
			.all<D1MemberRow>(),
		d1
			.prepare(
				`SELECT id, name, created_at AS createdAt, updated_at AS updatedAt
				FROM user WHERE placeholder_group_id = ?`,
			)
			.bind(groupId)
			.all<D1PlaceholderRow>(),
		d1
			.prepare(
				`SELECT id, kind, description, amount_cents AS amountCents,
					paid_by_user_id AS paidById, created_at AS createdAt,
					updated_at AS updatedAt
				FROM expense WHERE group_id = ?
				ORDER BY created_at ASC, id ASC`,
			)
			.bind(groupId)
			.all<D1ExpenseRow>(),
		d1
			.prepare(
				`SELECT es.id AS id, es.expense_id AS expenseId,
					es.user_id AS participantId, es.amount_cents AS amountCents
				FROM expense_split es
				INNER JOIN expense e ON e.id = es.expense_id
				WHERE e.group_id = ?
				ORDER BY es.expense_id ASC, es.user_id ASC`,
			)
			.bind(groupId)
			.all<D1ExpenseSplitRow>(),
	]);

	const groupRow = groupResult.results[0];
	if (!groupRow) return false;

	const members = memberResult.results;
	const placeholders = placeholderResult.results;
	const expenses = expenseResult.results;
	const splits = splitResult.results;

	let imported = false;
	storage.transactionSync(() => {
		const existing = doDb
			.select({ id: groupMeta.id })
			.from(groupMeta)
			.where(eq(groupMeta.id, 1))
			.get();
		if (existing) {
			imported = false;
			return;
		}

		const createdAt = toMs(groupRow.createdAt);
		const updatedAt = toMs(groupRow.updatedAt);
		doDb
			.insert(groupMeta)
			.values({
				id: 1,
				groupId,
				name: groupRow.name,
				createdByUserId: groupRow.createdByUserId,
				directoryVersion: 1,
				syncedDirectoryVersion: 1,
				nextRevision: 1,
				version: 0,
				createdAt,
				updatedAt,
			})
			.run();

		for (const row of members) {
			doDb
				.insert(member)
				.values({
					userId: row.userId,
					status: "active",
					version: 0,
					joinedAt: toMs(row.joinedAt),
					removedAt: null,
				})
				.run();
		}

		for (const row of placeholders) {
			doDb
				.insert(placeholder)
				.values({
					id: row.id,
					name: row.name,
					status: "active",
					assignedToUserId: null,
					version: 0,
					createdAt: toMs(row.createdAt),
					updatedAt: toMs(row.updatedAt),
				})
				.run();
		}

		for (const row of expenses) {
			doDb
				.insert(expense)
				.values({
					id: row.id,
					kind: row.kind === "settlement" ? "settlement" : "expense",
					description: row.description,
					amountCents: row.amountCents,
					paidById: row.paidById,
					version: 0,
					createdAt: toMs(row.createdAt),
					updatedAt: toMs(row.updatedAt),
				})
				.run();
		}

		for (const row of splits) {
			doDb
				.insert(expenseSplit)
				.values({
					id: row.id,
					expenseId: row.expenseId,
					participantId: row.participantId,
					amountCents: row.amountCents,
				})
				.run();
		}

		imported = true;
	});

	return imported;
}

/**
 * Pushes the DO's directory state (group name + active real-user members) to
 * central D1 when `directory_version` has advanced. Returns true on success
 * (or when there is nothing to sync), false on failure.
 */
export async function syncDirectoryToD1(
	d1: D1Database,
	doDb: DoDb,
): Promise<boolean> {
	const meta = doDb
		.select()
		.from(groupMeta)
		.where(eq(groupMeta.id, 1))
		.get();
	if (!meta) return true;
	if (meta.syncedDirectoryVersion >= meta.directoryVersion) return true;

	const targetVersion = meta.directoryVersion;
	try {
		const activeMembers = doDb
			.select({
				userId: member.userId,
				joinedAt: member.joinedAt,
			})
			.from(member)
			.where(eq(member.status, "active"))
			.orderBy(asc(member.userId))
			.all();

		const nowSec = Math.floor(Date.now() / 1000);
		const statements: D1PreparedStatement[] = [];

		statements.push(
			d1
				.prepare(
					`INSERT INTO app_group (id, name, created_by_user_id, created_at, updated_at, directory_version)
					VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						updated_at = excluded.updated_at,
						directory_version = excluded.directory_version
					WHERE excluded.directory_version >= app_group.directory_version`,
				)
				.bind(
					meta.groupId,
					meta.name,
					meta.createdByUserId,
					Math.floor(meta.createdAt / 1000),
					nowSec,
					targetVersion,
				),
		);

		statements.push(
			d1
				.prepare(
					`DELETE FROM group_member
					WHERE group_id = ?
						AND EXISTS (
							SELECT 1 FROM app_group WHERE id = ? AND directory_version = ?
						)`,
				)
				.bind(meta.groupId, meta.groupId, targetVersion),
		);

		for (const row of activeMembers) {
			statements.push(
				d1
					.prepare(
						`INSERT OR IGNORE INTO group_member (id, group_id, user_id, joined_at)
						SELECT ?, ?, ?, ?
						WHERE EXISTS (
							SELECT 1 FROM app_group WHERE id = ? AND directory_version = ?
						)`,
					)
					.bind(
						crypto.randomUUID(),
						meta.groupId,
						row.userId,
						Math.floor(row.joinedAt / 1000),
						meta.groupId,
						targetVersion,
					),
			);
		}

		await d1.batch(statements);

		doDb
			.update(groupMeta)
			.set({ syncedDirectoryVersion: targetVersion })
			.where(
				and(
					eq(groupMeta.id, 1),
					lt(groupMeta.syncedDirectoryVersion, targetVersion),
				),
			)
			.run();
		return true;
	} catch (error) {
		console.error("syncDirectoryToD1 failed", {
			groupId: meta.groupId,
			error: error instanceof Error ? error.message : "unknown error",
		});
		return false;
	}
}
