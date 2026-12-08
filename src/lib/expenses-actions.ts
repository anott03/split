"use server";

import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { requireCurrentUser } from "@/lib/current-user";
import { db, query } from "@/lib/db";
import { expense, expenseSplit, groupMember, user } from "@/lib/schema";
import {
	createExpenseInputSchema,
	createSettlementInputSchema,
	updateExpenseInputSchema,
} from "@/lib/expenses-schema";
import {
	type ActionResult,
	decodeInput,
	reject,
	requireGroupMember,
	revalidateHome,
	runServerAction,
} from "@/lib/server-action";
import { logEvent } from "@/lib/telemetry";

/**
 * Rejects unless every user id exists and is a member of the given group.
 */
const requireUsersInGroup = Effect.fn("requireUsersInGroup")(function* (
	groupId: string,
	userIds: string[],
	notInGroupReason: string,
) {
	if (userIds.length === 0) return;

	const existingUsers = yield* query("selectUsersById", () =>
		db.select({ id: user.id }).from(user).where(inArray(user.id, userIds)),
	);
	if (existingUsers.length !== userIds.length) {
		return yield* reject("One or more selected users do not exist");
	}

	const members = yield* query("selectGroupMembersById", () =>
		db
			.select({ userId: groupMember.userId })
			.from(groupMember)
			.where(
				and(
					eq(groupMember.groupId, groupId),
					inArray(groupMember.userId, userIds),
				),
			),
	);
	if (members.length !== userIds.length) {
		return yield* reject(notInGroupReason);
	}
});

const PARTICIPANTS_NOT_IN_GROUP =
	"Payer and participants must all be members of the group";

export async function createExpenseAction(
	input: unknown,
): Promise<ActionResult> {
	return runServerAction(
		"createExpense",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const data = yield* decodeInput(createExpenseInputSchema, input);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": data.groupId,
			});

			yield* requireGroupMember(currentUser.id, data.groupId);

			const userIds = Array.from(
				new Set([data.paidByUserId, ...data.splits.map((s) => s.userId)]),
			);
			yield* requireUsersInGroup(
				data.groupId,
				userIds,
				PARTICIPANTS_NOT_IN_GROUP,
			);

			const now = new Date();
			const expenseId = crypto.randomUUID();

			const inserts = [
				db.insert(expense).values({
					id: expenseId,
					kind: "expense",
					groupId: data.groupId,
					description: data.description,
					amountCents: data.amountCents,
					paidByUserId: data.paidByUserId,
					createdAt: data.transactionDate,
					updatedAt: now,
				}),
				...data.splits.map((s) =>
					db.insert(expenseSplit).values({
						id: crypto.randomUUID(),
						expenseId,
						userId: s.userId,
						amountCents: s.amountCents,
					}),
				),
			];
			yield* query("insertExpense", () =>
				db.batch(inserts as [(typeof inserts)[0], ...typeof inserts]),
			);

			const attributes = {
				"split.expense.id": expenseId,
				"split.expense.amount_cents": data.amountCents,
				"split.expense.split_count": data.splits.length,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Expense created", {
				...attributes,
				"split.group.id": data.groupId,
			});
			yield* revalidateHome;
		}),
	);
}

export async function updateExpenseAction(
	input: unknown,
): Promise<ActionResult> {
	return runServerAction(
		"updateExpense",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const data = yield* decodeInput(updateExpenseInputSchema, input);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": data.groupId,
				"split.expense.id": data.id,
			});

			const [target] = yield* query("selectExpense", () =>
				db
					.select({ id: expense.id, groupId: expense.groupId })
					.from(expense)
					.where(and(eq(expense.id, data.id), eq(expense.kind, "expense")))
					.limit(1),
			);
			if (!target) {
				return yield* reject("Expense not found");
			}
			const groupId = target.groupId;
			if (!groupId) {
				return yield* reject("Expense is not attached to a group");
			}
			if (groupId !== data.groupId) {
				return yield* reject("Expense does not belong to this group");
			}
			yield* requireGroupMember(currentUser.id, groupId);

			const userIds = Array.from(
				new Set([data.paidByUserId, ...data.splits.map((s) => s.userId)]),
			);
			yield* requireUsersInGroup(groupId, userIds, PARTICIPANTS_NOT_IN_GROUP);

			const now = new Date();
			const updates = [
				db
					.update(expense)
					.set({
						description: data.description,
						amountCents: data.amountCents,
						paidByUserId: data.paidByUserId,
						createdAt: data.transactionDate,
						updatedAt: now,
					})
					.where(eq(expense.id, data.id)),
				db.delete(expenseSplit).where(eq(expenseSplit.expenseId, data.id)),
				...data.splits.map((s) =>
					db.insert(expenseSplit).values({
						id: crypto.randomUUID(),
						expenseId: data.id,
						userId: s.userId,
						amountCents: s.amountCents,
					}),
				),
			];
			yield* query("updateExpense", () =>
				db.batch(updates as [(typeof updates)[0], ...typeof updates]),
			);

			const attributes = {
				"split.expense.amount_cents": data.amountCents,
				"split.expense.split_count": data.splits.length,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Expense updated", {
				...attributes,
				"split.expense.id": data.id,
				"split.group.id": groupId,
			});
			yield* revalidateHome;
		}),
	);
}

/**
 * Deletes an expense or settlement row (`kind`) the current user can access.
 */
const deleteTransaction = (kind: "expense" | "settlement", id: unknown) =>
	Effect.gen(function* () {
		const currentUser = yield* requireCurrentUser;
		yield* Effect.annotateCurrentSpan("enduser.id", currentUser.id);

		if (!id || typeof id !== "string") {
			return yield* reject("Invalid expense id");
		}
		yield* Effect.annotateCurrentSpan(`split.${kind}.id`, id);

		// Authorization: must be a member of the group the row belongs to.
		const [target] = yield* query("selectExpense", () =>
			db
				.select({ id: expense.id, groupId: expense.groupId, kind: expense.kind })
				.from(expense)
				.where(eq(expense.id, id))
				.limit(1),
		);
		if (!target) {
			return yield* reject("Expense not found");
		}
		const groupId = target.groupId;
		if (groupId) {
			yield* Effect.annotateCurrentSpan("split.group.id", groupId);
			yield* requireGroupMember(currentUser.id, groupId);
		}

		yield* query("deleteExpense", () =>
			db.delete(expense).where(eq(expense.id, id)),
		);

		yield* logEvent(
			target.kind === "settlement" ? "Settlement deleted" : "Expense deleted",
			{
				[`split.${target.kind}.id`]: id,
				"split.group.id": groupId,
			},
		);
		yield* revalidateHome;
	});

export async function deleteExpenseAction(id: string): Promise<ActionResult> {
	return runServerAction("deleteExpense", deleteTransaction("expense", id));
}

export async function createSettlementAction(
	input: unknown,
): Promise<ActionResult> {
	return runServerAction(
		"createSettlement",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const data = yield* decodeInput(createSettlementInputSchema, input);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": data.groupId,
			});

			yield* requireGroupMember(currentUser.id, data.groupId);
			yield* requireUsersInGroup(
				data.groupId,
				[data.fromUserId, data.toUserId],
				"Both users must be members of the group",
			);

			const now = new Date();
			const expenseId = crypto.randomUUID();

			yield* query("insertSettlement", () =>
				db.batch([
					db.insert(expense).values({
						id: expenseId,
						kind: "settlement",
						groupId: data.groupId,
						description: "settle up",
						amountCents: data.amountCents,
						paidByUserId: data.fromUserId,
						createdAt: now,
						updatedAt: now,
					}),
					db.insert(expenseSplit).values({
						id: crypto.randomUUID(),
						expenseId,
						userId: data.toUserId,
						amountCents: data.amountCents,
					}),
				]),
			);

			const attributes = {
				"split.settlement.id": expenseId,
				"split.settlement.amount_cents": data.amountCents,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Settlement recorded", {
				...attributes,
				"split.group.id": data.groupId,
			});
			yield* revalidateHome;
		}),
	);
}

export async function deleteSettlementAction(
	id: string,
): Promise<ActionResult> {
	return runServerAction(
		"deleteSettlement",
		deleteTransaction("settlement", id),
	);
}
