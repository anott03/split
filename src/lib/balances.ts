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
	owesCents: number;
	isOwedCents: number;
	contributions: Contribution[];
};

export type DirectDebt = {
	debtor: Person;
	creditor: Person;
	amountCents: number;
};

export type BalanceMatch = DirectDebt & {
	directAmountCents: number;
	debtBeforeCents: number;
	creditBeforeCents: number;
};

export type BalanceCalculation = {
	directDebts: DirectDebt[];
	positions: BalancePosition[];
	matches: BalanceMatch[];
};

export function calculateBalances(splits: BalanceSplit[]): BalanceCalculation {
	const positionsById = new Map<string, BalancePosition>();
	const debtsByPair = new Map<string, DirectDebt>();

	function record(person: Person, contribution: Contribution) {
		let position = positionsById.get(person.id);
		if (!position) {
			position = { person, netCents: 0, owesCents: 0, isOwedCents: 0, contributions: [] };
			positionsById.set(person.id, position);
		}
		position.contributions.push(contribution);
	}

	for (const { paidBy, shareFor, amountCents, ...transaction } of splits) {
		if (paidBy.id === shareFor.id) continue;
		// Store one signed amount per pair, so a payment in the opposite direction reduces the debt.
		const shareForFirst = shareFor.id < paidBy.id;
		const first = shareForFirst ? shareFor : paidBy;
		const second = shareForFirst ? paidBy : shareFor;
		const pair = JSON.stringify([first.id, second.id]);
		const debt = debtsByPair.get(pair) ?? { debtor: first, creditor: second, amountCents: 0 };
		debt.amountCents += shareForFirst ? amountCents : -amountCents;
		debtsByPair.set(pair, debt);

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

	const directDebts: DirectDebt[] = [];
	for (const { debtor, creditor, amountCents } of debtsByPair.values()) {
		if (amountCents === 0) continue;
		const directDebt = amountCents > 0
			? { debtor, creditor, amountCents }
			: { debtor: creditor, creditor: debtor, amountCents: -amountCents };
		directDebts.push(directDebt);
		positionsById.get(directDebt.debtor.id)!.owesCents += directDebt.amountCents;
		positionsById.get(directDebt.creditor.id)!.isOwedCents += directDebt.amountCents;
	}

	const positions = [...positionsById.values()];
	for (const position of positions) {
		position.netCents = position.isOwedCents - position.owesCents;
	}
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
		const debtorFirst = debtor.person.id < creditor.person.id;
		const pair = debtorFirst
			? [debtor.person.id, creditor.person.id]
			: [creditor.person.id, debtor.person.id];
		const directCents = debtsByPair.get(JSON.stringify(pair))?.amountCents ?? 0;
		matches.push({
			debtor: debtor.person,
			creditor: creditor.person,
			amountCents,
			directAmountCents: Math.max(0, debtorFirst ? directCents : -directCents),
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
	return { directDebts, positions, matches };
}
