import { and, desc, eq, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { calculateBalances } from "@/lib/balances";
import { db } from "@/lib/db";
import { expense, expenseSplit, user } from "@/lib/schema";
import { Effect, Data } from "effect";

export type UserSummary = {
	id: string;
	name: string;
	email: string;
};

export type ExpenseSplitRow = {
	user: UserSummary;
	amountCents: number;
};

export type ExpenseRow = {
	id: string;
	description: string;
	amountCents: number;
	createdAt: Date;
	paidBy: UserSummary;
	splits: ExpenseSplitRow[];
};

export type SettlementRow = {
	id: string;
	amountCents: number;
	createdAt: Date;
	from: UserSummary;
	to: UserSummary;
};

export class ListExpensesError extends Data.TaggedError("ListExpensesError")<{
    readonly cause: unknown;
}> {}

export class ListSettlementsError extends Data.TaggedError("ListSettlementsError")<{
    readonly cause: unknown;
}> {}

export class ComputeBalancesError extends Data.TaggedError("ComputeBalancesError")<{
    readonly cause: unknown;
}> {}

export function listExpenses(groupId: string) {
    return Effect.gen(function*() {
        const expenseRows = yield* Effect.tryPromise({
            try: () => db
                .select({
                    id: expense.id,
                    description: expense.description,
                    amountCents: expense.amountCents,
                    createdAt: expense.createdAt,
                    paidById: expense.paidByUserId,
                    paidByName: user.name,
                    paidByEmail: user.email,
                })
                .from(expense)
                .innerJoin(user, eq(user.id, expense.paidByUserId))
                .where(and(eq(expense.kind, "expense"), eq(expense.groupId, groupId)))
                .orderBy(desc(expense.createdAt)),
            catch: (cause) => new ListExpensesError({ cause }),
        });

        if (expenseRows.length === 0) return [];

        const splitRows = yield* Effect.tryPromise({
            try: () => db
                .select({
                    expenseId: expenseSplit.expenseId,
                    amountCents: expenseSplit.amountCents,
                    userId: user.id,
                    userName: user.name,
                    userEmail: user.email,
                })
                .from(expenseSplit)
                .innerJoin(user, eq(user.id, expenseSplit.userId))
                .innerJoin(expense, eq(expense.id, expenseSplit.expenseId))
                .where(and(eq(expense.kind, "expense"), eq(expense.groupId, groupId))),
            catch: (cause) => new ListExpensesError({ cause }),
        });

        const splitsByExpense = new Map<string, ExpenseSplitRow[]>();
        for (const row of splitRows) {
            const list = splitsByExpense.get(row.expenseId) ?? [];
            list.push({
                user: { id: row.userId, name: row.userName, email: row.userEmail },
                amountCents: row.amountCents,
            });
            splitsByExpense.set(row.expenseId, list);
        }

        return expenseRows.map((row) => ({
            id: row.id,
            description: row.description,
            amountCents: row.amountCents,
            createdAt: row.createdAt,
            paidBy: {
                id: row.paidById,
                name: row.paidByName,
                email: row.paidByEmail,
            },
            splits: (splitsByExpense.get(row.id) ?? []).sort((a, b) =>
                a.user.name.localeCompare(b.user.name),
            ),
        }));
    }).pipe(
        Effect.withSpan("listExpenses", { attributes: { "split.group.id": groupId } }),
    );
}

/**
 * List settlements (kind === "settlement"). Each settlement is an expense
 * with a single split row: the payer paid the recipient (split row's user).
 */
export function listSettlements(groupId: string) {
    return Effect.gen(function*() {
        const fromUser = alias(user, "from_user");
        const toUser = alias(user, "to_user");

        const rows = yield* Effect.tryPromise({
            try: () => db
                .select({
                    id: expense.id,
                    amountCents: expense.amountCents,
                    createdAt: expense.createdAt,
                    fromId: fromUser.id,
                    fromName: fromUser.name,
                    fromEmail: fromUser.email,
                    toId: toUser.id,
                    toName: toUser.name,
                    toEmail: toUser.email,
                })
                .from(expense)
                .innerJoin(fromUser, eq(fromUser.id, expense.paidByUserId))
                .innerJoin(expenseSplit, eq(expenseSplit.expenseId, expense.id))
                .innerJoin(toUser, eq(toUser.id, expenseSplit.userId))
                .where(
                    and(eq(expense.kind, "settlement"), eq(expense.groupId, groupId)),
                )
                .orderBy(desc(expense.createdAt)),
            catch: (cause) => new ListSettlementsError({ cause }),
        });

        return rows.map((row) => ({
            id: row.id,
            amountCents: row.amountCents,
            createdAt: row.createdAt,
            from: { id: row.fromId, name: row.fromName, email: row.fromEmail },
            to: { id: row.toId, name: row.toName, email: row.toEmail },
        }));
    }).pipe(
        Effect.withSpan("listSettlements", { attributes: { "split.group.id": groupId } }),
    );
}

export function computeBalances(groupId: string) {
    return Effect.gen(function*() {
        const shareFor = alias(user, "share_for");
        const rows = yield* Effect.tryPromise({
            try: () => db
                .select({
                    transactionId: expense.id,
                    kind: expense.kind,
                    description: expense.description,
                    createdAt: expense.createdAt,
                    paidBy: { id: user.id, name: user.name },
                    shareFor: { id: shareFor.id, name: shareFor.name },
                    amountCents: expenseSplit.amountCents,
                })
                .from(expenseSplit)
                .innerJoin(expense, eq(expense.id, expenseSplit.expenseId))
                .innerJoin(user, eq(user.id, expense.paidByUserId))
                .innerJoin(shareFor, eq(shareFor.id, expenseSplit.userId))
                .where(
                    and(
                        ne(expenseSplit.userId, expense.paidByUserId),
                        eq(expense.groupId, groupId),
                    ),
                )
                // Preserve the original grouped query's pair order for tied balances.
                .orderBy(expense.paidByUserId, expenseSplit.userId, expense.id),
            catch: (cause) => new ComputeBalancesError({ cause }),
        });

        return calculateBalances(rows);
    }).pipe(
        Effect.withSpan("computeBalances", { attributes: { "split.group.id": groupId } }),
    );
}
