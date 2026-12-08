import { Schema } from "effect";

const requiredId = (message: string) =>
	Schema.String.check(Schema.isMinLength(1, { message }));

const positiveCents = Schema.Number.check(
	Schema.isInt({ message: "Amount must be a whole number of cents" }),
	Schema.isGreaterThan(0, { message: "Amount must be greater than zero" }),
);

// Expense amounts are signed: a negative total (with negative shares) records a
// refund or discount, which reduces what participants owe the payer.
const nonZeroCents = Schema.Number.check(
	Schema.isInt({ message: "Amount must be a whole number of cents" }),
	Schema.makeFilter((v: number) => v !== 0 || "Amount cannot be zero"),
);

export const splitInputSchema = Schema.Struct({
	userId: Schema.String.check(Schema.isMinLength(1)),
	amountCents: nonZeroCents,
});

const expenseFields = {
	groupId: requiredId("Missing group"),
	description: Schema.Trim.check(
		Schema.isMinLength(1, { message: "Description is required" }),
		Schema.isMaxLength(200),
	),
	amountCents: nonZeroCents,
	transactionDate: Schema.DateFromString.annotate({
		message: "Select a valid transaction date",
	}),
	paidByUserId: requiredId("Select who paid"),
	splits: Schema.Array(splitInputSchema).check(
		Schema.isMinLength(1, { message: "Add at least one participant" }),
	),
};

type ExpenseFields = Schema.Struct.Type<typeof expenseFields>;

const splitsSumToTotal = Schema.makeFilter<ExpenseFields>((value) =>
	value.splits.reduce((sum, s) => sum + s.amountCents, 0) === value.amountCents
		? undefined
		: { path: ["splits"], issue: "Split amounts must sum to the total" },
);

const splitsMatchTotalSign = Schema.makeFilter<ExpenseFields>((value) =>
	value.splits.every((s) => Math.sign(s.amountCents) === Math.sign(value.amountCents))
		? undefined
		: {
				path: ["splits"],
				issue: "Split amounts must have the same sign as the total",
			},
);

const splitsAreUnique = Schema.makeFilter<ExpenseFields>((value) =>
	new Set(value.splits.map((s) => s.userId)).size === value.splits.length
		? undefined
		: { path: ["splits"], issue: "Each participant may only appear once" },
);

export const createExpenseInputSchema = Schema.Struct(expenseFields).check(
	splitsSumToTotal,
	splitsMatchTotalSign,
	splitsAreUnique,
);

export type CreateExpenseInput = typeof createExpenseInputSchema.Type;

export const updateExpenseInputSchema = Schema.Struct({
	...expenseFields,
	id: requiredId("Missing expense"),
}).check(splitsSumToTotal, splitsMatchTotalSign, splitsAreUnique);

export type UpdateExpenseInput = typeof updateExpenseInputSchema.Type;

export const createSettlementInputSchema = Schema.Struct({
	groupId: requiredId("Missing group"),
	fromUserId: requiredId("Select who is paying"),
	toUserId: requiredId("Select who is being paid"),
	amountCents: positiveCents,
}).check(
	Schema.makeFilter((v) =>
		v.fromUserId !== v.toUserId
			? undefined
			: { path: ["toUserId"], issue: "From and to must be different users" },
	),
);

export type CreateSettlementInput = typeof createSettlementInputSchema.Type;
