import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import {
	HISTORY_ACTION_TYPES,
	HISTORY_ENTITY_TYPES,
} from "./types";

export const groupMeta = sqliteTable("group_meta", {
	// Always 1: each Durable Object holds exactly one group.
	id: integer("id").primaryKey(),
	groupId: text("group_id").notNull(),
	name: text("name").notNull(),
	createdByUserId: text("created_by_user_id").notNull(),
	directoryVersion: integer("directory_version").notNull().default(0),
	syncedDirectoryVersion: integer("synced_directory_version")
		.notNull()
		.default(0),
	nextRevision: integer("next_revision").notNull().default(1),
	version: integer("version").notNull().default(0),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const member = sqliteTable("member", {
	userId: text("user_id").primaryKey(),
	status: text("status", { enum: ["active", "removed"] }).notNull(),
	version: integer("version").notNull().default(0),
	joinedAt: integer("joined_at").notNull(),
	removedAt: integer("removed_at"),
});

export const placeholder = sqliteTable("placeholder", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	status: text("status", {
		enum: ["active", "removed", "assigned"],
	}).notNull(),
	assignedToUserId: text("assigned_to_user_id"),
	version: integer("version").notNull().default(0),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const expense = sqliteTable(
	"expense",
	{
		id: text("id").primaryKey(),
		kind: text("kind", { enum: ["expense", "settlement"] }).notNull(),
		description: text("description").notNull(),
		amountCents: integer("amount_cents").notNull(),
		paidById: text("paid_by_id").notNull(),
		version: integer("version").notNull().default(1),
		createdAt: integer("created_at").notNull(),
		updatedAt: integer("updated_at").notNull(),
	},
	(table) => [index("expense_created_at_idx").on(table.createdAt)],
);

export const expenseSplit = sqliteTable(
	"expense_split",
	{
		id: text("id").primaryKey(),
		expenseId: text("expense_id")
			.notNull()
			.references(() => expense.id, { onDelete: "cascade" }),
		participantId: text("participant_id").notNull(),
		amountCents: integer("amount_cents").notNull(),
	},
	(table) => [
		uniqueIndex("expense_split_expense_participant_unique").on(
			table.expenseId,
			table.participantId,
		),
		index("expense_split_participant_idx").on(table.participantId),
	],
);

export const actionHistory = sqliteTable(
	"action_history",
	{
		seq: integer("seq").primaryKey({ autoIncrement: true }),
		id: text("id").notNull().unique(),
		actorUserId: text("actor_user_id").notNull(),
		actionType: text("action_type", {
			enum: HISTORY_ACTION_TYPES,
		}).notNull(),
		entityType: text("entity_type", {
			enum: HISTORY_ENTITY_TYPES,
		}).notNull(),
		entityId: text("entity_id").notNull(),
		summaryJson: text("summary_json").notNull(),
		beforeJson: text("before_json"),
		afterJson: text("after_json"),
		revertsSeq: integer("reverts_seq"),
		revertedBySeq: integer("reverted_by_seq"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		index("action_history_entity_id_idx").on(table.entityId),
		index("action_history_reverts_seq_idx").on(table.revertsSeq),
	],
);

export const doSchema = {
	groupMeta,
	member,
	placeholder,
	expense,
	expenseSplit,
	actionHistory,
};

export type DoDb = DrizzleSqliteDODatabase<typeof doSchema>;

/**
 * Common synchronous query interface implemented by both the Durable Object
 * database and its transaction handle.
 */
export type DoExecutor = BaseSQLiteDatabase<
	"sync",
	SqlStorageCursor<Record<string, SqlStorageValue>>,
	typeof doSchema
>;

export type ExpenseRow = typeof expense.$inferSelect;
export type ExpenseSplitRow = typeof expenseSplit.$inferSelect;
export type MemberRow = typeof member.$inferSelect;
export type PlaceholderRow = typeof placeholder.$inferSelect;
export type GroupMetaRow = typeof groupMeta.$inferSelect;
export type ActionHistoryRow = typeof actionHistory.$inferSelect;
