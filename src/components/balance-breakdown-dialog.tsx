"use client";

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { BalanceCalculation, BalancePosition } from "@/lib/balances";
import { formatCents } from "@/lib/format";

const transactionDate = new Intl.DateTimeFormat("en-US", {
	dateStyle: "medium",
});

function PersonBalance({
	position: { person, netCents, contributions },
	maxNetCents,
}: {
	position: BalancePosition;
	maxNetCents: number;
}) {
	const barWidth = `${(Math.abs(netCents) / maxNetCents) * 100}%`;
	const status = netCents < 0 ? "owes" : "is owed";

	return (
		<details className="min-w-0 rounded-md border">
			<summary className="cursor-pointer rounded-md p-3 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
				<span className="wrap-anywhere font-semibold">{person.name}</span>{" "}
				<span className="text-xs text-muted-foreground tabular-nums">
					{netCents === 0
						? `settled · ${formatCents(0)}`
						: `${status} ${formatCents(Math.abs(netCents))}`}
				</span>
				<span
					aria-hidden="true"
					className="mt-2 grid h-2 grid-cols-2 rounded-sm bg-muted"
				>
					<span className="flex justify-end border-r border-muted-foreground/50">
						{netCents < 0 && (
							<span
								className="rounded-l-sm bg-amber-600 dark:bg-amber-400"
								style={{ width: barWidth }}
							/>
						)}
					</span>
					<span className="flex">
						{netCents > 0 && (
							<span
								className="rounded-r-sm bg-emerald-600 dark:bg-emerald-400"
								style={{ width: barWidth }}
							/>
						)}
					</span>
				</span>
			</summary>
			<ul className="divide-y border-t px-3">
				{contributions.map((entry) => {
					const isSettlement = entry.kind === "settlement";
					const { name } = entry.counterparty;
					const expenseShare = entry.isPayer ? `Covered ${name}’s share` : `Share covered by ${name}`;
					const settlement = entry.isPayer ? `Sent to ${name}` : `Received from ${name}`;

					return (
						<li
							key={`${entry.transactionId}-${entry.counterparty.id}`}
							className="flex items-baseline justify-between gap-3 py-2"
						>
							<div className="min-w-0 wrap-anywhere">
								<p>{isSettlement ? "Recorded settlement" : entry.description}</p>
								<p className="text-xs text-muted-foreground">
									{isSettlement ? settlement : expenseShare}
									{" · "}{transactionDate.format(entry.createdAt)}
								</p>
							</div>
							<span className="shrink-0 tabular-nums">
								{entry.deltaCents > 0 && "+"}{formatCents(entry.deltaCents)}
							</span>
						</li>
					);
				})}
			</ul>
		</details>
	);
}

export function BalanceBreakdownDialog({ positions, matches }: BalanceCalculation) {
	const maxNetCents = positions.reduce(
		(max, { netCents }) => Math.max(max, Math.abs(netCents)),
		1,
	);

	return (
		<Dialog>
			<DialogTrigger render={<Button variant="ghost" size="sm" />}>
				how it’s calculated
			</DialogTrigger>
			<DialogContent className="min-w-0 gap-6 font-mono sm:max-w-xl">
				<DialogHeader className="pr-8">
					<DialogTitle>Balance breakdown</DialogTitle>
					<DialogDescription>
						Follow the recorded transactions from individual shares to the
						suggested payments.
					</DialogDescription>
				</DialogHeader>

				<section className="grid min-w-0 gap-2">
					<h3 className="font-semibold">1. Add up each person’s balance</h3>
					<p className="text-muted-foreground">
						Each share adds to the balance of the person who paid and subtracts
						from the person it covered. A recorded settlement does the same for
						the sender and recipient. Paying your own share has no effect.
					</p>

					{positions.length === 0 ? (
						<p className="text-muted-foreground">
							No recorded transactions between different people.
						</p>
					) : (
						<>
							<p className="text-xs text-muted-foreground">
								Select a person to see the transactions behind their total.
							</p>
							<div
								aria-hidden="true"
								className="flex justify-between text-xs text-muted-foreground"
							>
								<span>owes</span>
								<span>is owed</span>
							</div>
							{positions.map((position) => (
								<PersonBalance
									key={position.person.id}
									position={position}
									maxNetCents={maxNetCents}
								/>
							))}
						</>
					)}
				</section>

				<section className="grid min-w-0 gap-2">
					<h3 className="font-semibold">2. Match debts to credits</h3>
					{matches.length === 0 ? (
						<p className="text-muted-foreground">All balances are zero. No payments needed.</p>
					) : (
						<>
							<p className="text-muted-foreground">
								Split orders debts and credits from largest to smallest, then
								matches the first person on each list. The suggested payment is
								the smaller of the two remaining amounts. When one person reaches
								zero, Split moves to the next person on their list.
							</p>
							<ol className="list-decimal space-y-3 pl-6">
								{matches.map(({ debtor, creditor, amountCents, debtBeforeCents, creditBeforeCents }) => (
									<li key={`${debtor.id}-${creditor.id}`} className="wrap-anywhere pl-1 tabular-nums">
										<p className="font-semibold">
											{debtor.name} pays {creditor.name} {formatCents(amountCents)}
										</p>
										<p className="text-xs text-muted-foreground">
											{debtor.name}’s debt: {formatCents(debtBeforeCents)} → {formatCents(debtBeforeCents - amountCents)}
											<br />
											{creditor.name}’s credit: {formatCents(creditBeforeCents)} → {formatCents(creditBeforeCents - amountCents)}
										</p>
									</li>
								))}
							</ol>
						</>
					)}
				</section>
			</DialogContent>
		</Dialog>
	);
}
