import { Schema } from "effect";

const requiredId = (message: string) =>
	Schema.String.pipe(Schema.minLength(1, { message: () => message }));

const positiveCents = Schema.Number.pipe(
	Schema.int({ message: () => "Amount must be a whole number of cents" }),
	Schema.positive({ message: () => "Amount must be greater than zero" }),
);

export const splitInputSchema = Schema.Struct({
	userId: Schema.String.pipe(Schema.minLength(1)),
	amountCents: Schema.Number.pipe(Schema.int(), Schema.positive()),
});

const expenseFields = {
	groupId: requiredId("Missing group"),
	description: Schema.Trim.pipe(
		Schema.minLength(1, { message: () => "Description is required" }),
		Schema.maxLength(200),
	),
	amountCents: positiveCents,
	transactionDate: Schema.Date.annotations({
		message: () => "Select a valid transaction date",
	}),
	paidByUserId: requiredId("Select who paid"),
	splits: Schema.Array(splitInputSchema).pipe(
		Schema.minItems(1, { message: () => "Add at least one participant" }),
	),
};

type ExpenseFields = Schema.Struct.Type<typeof expenseFields>;

const splitsSumToTotal = (value: ExpenseFields) =>
	value.splits.reduce((sum, s) => sum + s.amountCents, 0) === value.amountCents
		? undefined
		: { path: ["splits"], message: "Split amounts must sum to the total" };

const splitsAreUnique = (value: ExpenseFields) =>
	new Set(value.splits.map((s) => s.userId)).size === value.splits.length
		? undefined
		: { path: ["splits"], message: "Each participant may only appear once" };

export const createExpenseInputSchema = Schema.Struct(expenseFields).pipe(
	Schema.filter(splitsSumToTotal),
	Schema.filter(splitsAreUnique),
);

export type CreateExpenseInput = typeof createExpenseInputSchema.Type;

export const updateExpenseInputSchema = Schema.Struct({
	...expenseFields,
	id: requiredId("Missing expense"),
}).pipe(Schema.filter(splitsSumToTotal), Schema.filter(splitsAreUnique));

export type UpdateExpenseInput = typeof updateExpenseInputSchema.Type;

export const createSettlementInputSchema = Schema.Struct({
	groupId: requiredId("Missing group"),
	fromUserId: requiredId("Select who is paying"),
	toUserId: requiredId("Select who is being paid"),
	amountCents: positiveCents,
}).pipe(
	Schema.filter((v) =>
		v.fromUserId !== v.toUserId
			? undefined
			: { path: ["toUserId"], message: "From and to must be different users" },
	),
);

export type CreateSettlementInput = typeof createSettlementInputSchema.Type;
