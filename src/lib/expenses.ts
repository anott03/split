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
