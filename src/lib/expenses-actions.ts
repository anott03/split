"use server";

import { Effect, Schema } from "effect";
import type { ExpenseMutationReceipt, MutationReceipt } from "@/do/types";
import { requireCurrentUser } from "@/lib/current-user";
import {
	createExpenseInputSchema,
	createSettlementInputSchema,
	updateExpenseInputSchema,
} from "@/lib/expenses-schema";
import { callGroupDo } from "@/lib/group-do";
import {
	type ActionResult,
	decodeInput,
	revalidateHome,
	runServerAction,
} from "@/lib/server-action";
import { logEvent } from "@/lib/telemetry";

const deleteTransactionSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	id: Schema.String.check(Schema.isMinLength(1)),
});

export async function createExpenseAction(
	input: unknown,
): Promise<ActionResult<{ expenseId: string; historyEntryId: string }>> {
	return runServerAction(
		"createExpense",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const data = yield* decodeInput(createExpenseInputSchema, input);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": data.groupId,
			});

			const receipt = yield* callGroupDo<ExpenseMutationReceipt>(
				"createExpense",
				data.groupId,
				(stub) =>
					stub.createExpense({
						groupId: data.groupId,
						actorUserId: currentUser.id,
						description: data.description,
						amountCents: data.amountCents,
						paidById: data.paidByUserId,
						transactionDateMs: data.transactionDate.getTime(),
						splits: data.splits.map((s) => ({
							participantId: s.userId,
							amountCents: s.amountCents,
						})),
					}),
			);

			const attributes = {
				"split.expense.id": receipt.expenseId,
				"split.expense.amount_cents": data.amountCents,
				"split.expense.split_count": data.splits.length,
				"split.history.seq": receipt.seq,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Expense created", {
				...attributes,
				"split.group.id": data.groupId,
			});
			yield* revalidateHome;
			return {
				expenseId: receipt.expenseId,
				historyEntryId: receipt.historyEntryId,
			};
		}),
	);
}

export async function updateExpenseAction(
	input: unknown,
): Promise<ActionResult<{ expenseId: string; historyEntryId: string }>> {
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

			const receipt = yield* callGroupDo<ExpenseMutationReceipt>(
				"updateExpense",
				data.groupId,
				(stub) =>
					stub.updateExpense({
						groupId: data.groupId,
						actorUserId: currentUser.id,
						expenseId: data.id,
						description: data.description,
						amountCents: data.amountCents,
						paidById: data.paidByUserId,
						transactionDateMs: data.transactionDate.getTime(),
						splits: data.splits.map((s) => ({
							participantId: s.userId,
							amountCents: s.amountCents,
						})),
					}),
			);

			const attributes = {
				"split.expense.id": receipt.expenseId,
				"split.expense.amount_cents": data.amountCents,
				"split.expense.split_count": data.splits.length,
				"split.history.seq": receipt.seq,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Expense updated", {
				...attributes,
				"split.group.id": data.groupId,
			});
			yield* revalidateHome;
			return {
				expenseId: receipt.expenseId,
				historyEntryId: receipt.historyEntryId,
			};
		}),
	);
}

export async function deleteExpenseAction(
	input: unknown,
): Promise<ActionResult<{ historyEntryId: string }>> {
	return runServerAction(
		"deleteExpense",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const data = yield* decodeInput(
				deleteTransactionSchema,
				input,
				"Invalid input",
			);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": data.groupId,
				"split.expense.id": data.id,
			});

			const receipt = yield* callGroupDo<
				MutationReceipt & { kind: "expense" | "settlement" }
			>("deleteTransaction", data.groupId, (stub) =>
				stub.deleteTransaction({
					groupId: data.groupId,
					actorUserId: currentUser.id,
					kind: "expense",
					expenseId: data.id,
				}),
			);

			const attributes = {
				"split.expense.id": data.id,
				"split.history.seq": receipt.seq,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Expense deleted", {
				...attributes,
				"split.group.id": data.groupId,
			});
			yield* revalidateHome;
			return { historyEntryId: receipt.historyEntryId };
		}),
	);
}

export async function createSettlementAction(
	input: unknown,
): Promise<ActionResult<{ expenseId: string; historyEntryId: string }>> {
	return runServerAction(
		"createSettlement",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const data = yield* decodeInput(createSettlementInputSchema, input);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": data.groupId,
			});

			const receipt = yield* callGroupDo<ExpenseMutationReceipt>(
				"createSettlement",
				data.groupId,
				(stub) =>
					stub.createSettlement({
						groupId: data.groupId,
						actorUserId: currentUser.id,
						fromId: data.fromUserId,
						toId: data.toUserId,
						amountCents: data.amountCents,
					}),
			);

			const attributes = {
				"split.settlement.id": receipt.expenseId,
				"split.settlement.amount_cents": data.amountCents,
				"split.history.seq": receipt.seq,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Settlement recorded", {
				...attributes,
				"split.group.id": data.groupId,
			});
			yield* revalidateHome;
			return {
				expenseId: receipt.expenseId,
				historyEntryId: receipt.historyEntryId,
			};
		}),
	);
}

export async function deleteSettlementAction(
	input: unknown,
): Promise<ActionResult<{ historyEntryId: string }>> {
	return runServerAction(
		"deleteSettlement",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const data = yield* decodeInput(
				deleteTransactionSchema,
				input,
				"Invalid input",
			);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": data.groupId,
				"split.settlement.id": data.id,
			});

			const receipt = yield* callGroupDo<
				MutationReceipt & { kind: "expense" | "settlement" }
			>("deleteTransaction", data.groupId, (stub) =>
				stub.deleteTransaction({
					groupId: data.groupId,
					actorUserId: currentUser.id,
					kind: "settlement",
					expenseId: data.id,
				}),
			);

			const attributes = {
				"split.settlement.id": data.id,
				"split.history.seq": receipt.seq,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Settlement deleted", {
				...attributes,
				"split.group.id": data.groupId,
			});
			yield* revalidateHome;
			return { historyEntryId: receipt.historyEntryId };
		}),
	);
}
