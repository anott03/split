import type { UserSummary } from "@/lib/expenses";

type Person = Pick<UserSummary, "id" | "name">;

export type BalanceSplit = {
	transactionId: string;
	kind: "expense" | "settlement";
	description: string;
	createdAt: Date;
	paidBy: Person;
	shareFor: Person;
	amountCents: number;
};

type Contribution = Pick<BalanceSplit, "transactionId" | "kind" | "description" | "createdAt"> & {
	counterparty: Person;
	isPayer: boolean;
	deltaCents: number;
};

export type BalancePosition = {
	person: Person;
	netCents: number;
	contributions: Contribution[];
};

export type BalanceMatch = {
	debtor: Person;
	creditor: Person;
	amountCents: number;
	debtBeforeCents: number;
	creditBeforeCents: number;
};

export type BalanceCalculation = {
	positions: BalancePosition[];
	matches: BalanceMatch[];
};

export function calculateBalances(splits: BalanceSplit[]): BalanceCalculation {
	const positionsById = new Map<string, BalancePosition>();

	function record(person: Person, contribution: Contribution) {
		let position = positionsById.get(person.id);
		if (!position) {
			position = { person, netCents: 0, contributions: [] };
			positionsById.set(person.id, position);
		}
		position.netCents += contribution.deltaCents;
		position.contributions.push(contribution);
	}

	for (const { paidBy, shareFor, amountCents, ...transaction } of splits) {
		if (paidBy.id === shareFor.id) continue;
		record(paidBy, {
			...transaction,
			counterparty: shareFor,
			isPayer: true,
			deltaCents: amountCents,
		});
		record(shareFor, {
			...transaction,
			counterparty: paidBy,
			isPayer: false,
			deltaCents: -amountCents,
		});
	}

	const positions = [...positionsById.values()];
	const debtors = positions
		.filter(({ netCents }) => netCents < 0)
		.sort((a, b) => a.netCents - b.netCents)
		.map(({ person, netCents }) => ({ person, remainingCents: -netCents }));
	const creditors = positions
		.filter(({ netCents }) => netCents > 0)
		.sort((a, b) => b.netCents - a.netCents)
		.map(({ person, netCents }) => ({ person, remainingCents: netCents }));

	const matches: BalanceMatch[] = [];
	let debtorIndex = 0;
	let creditorIndex = 0;
	while (debtorIndex < debtors.length && creditorIndex < creditors.length) {
		const debtor = debtors[debtorIndex];
		const creditor = creditors[creditorIndex];
		const amountCents = Math.min(debtor.remainingCents, creditor.remainingCents);
		matches.push({
			debtor: debtor.person,
			creditor: creditor.person,
			amountCents,
			debtBeforeCents: debtor.remainingCents,
			creditBeforeCents: creditor.remainingCents,
		});
		debtor.remainingCents -= amountCents;
		creditor.remainingCents -= amountCents;
		if (debtor.remainingCents === 0) debtorIndex++;
		if (creditor.remainingCents === 0) creditorIndex++;
	}

	for (const { contributions } of positions) {
		contributions.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
	}
	positions.sort((a, b) => a.person.name.localeCompare(b.person.name));
	return { positions, matches };
}
