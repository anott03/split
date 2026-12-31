"use client";

import { ArrowRight } from "lucide-react";

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { BalanceCalculation, BalanceMatch, BalancePosition, DirectDebt } from "@/lib/balances";
import { formatCents } from "@/lib/format";

const transactionDate = new Intl.DateTimeFormat("en-US", {
	dateStyle: "medium",
});

function PersonBalance({
	position: { person, netCents, owesCents, isOwedCents, contributions },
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
				{owesCents > 0 && isOwedCents > 0 && (
					<span className="mt-1 block text-xs text-muted-foreground tabular-nums">
						{formatCents(isOwedCents)} to receive − {formatCents(owesCents)} to pay
					</span>
				)}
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
					// Negative expenses (refunds, discounts) move the balance back toward the participant.
					const isCredit = entry.isPayer ? entry.deltaCents < 0 : entry.deltaCents > 0;
					const expenseShare = isCredit
						? entry.isPayer ? `Credit for ${name}` : `Credit from ${name}`
						: entry.isPayer ? `Paid for ${name}` : `Paid by ${name}`;
					const settlement = entry.isPayer ? `Sent to ${name}` : `Received from ${name}`;

					return (
						<li
							key={`${entry.transactionId}-${entry.counterparty.id}`}
							className="flex items-baseline justify-between gap-3 py-2"
						>
							<div className="min-w-0 wrap-anywhere">
								<p>{isSettlement ? "Settlement" : entry.description}</p>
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

function TransferLine({ debtor, creditor, amountCents, verb }: DirectDebt & { verb: "owes" | "pays" }) {
	return (
		<p className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 font-semibold">
			<span className="flex min-w-0 items-center gap-2 wrap-anywhere">
				<span>{debtor.name}</span>
				<span className="sr-only">{verb}</span>
				<ArrowRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
				<span>{creditor.name}</span>
			</span>
			<span className="wrap-anywhere tabular-nums">{formatCents(amountCents)}</span>
		</p>
	);
}

function PaymentStep({ directAmountCents, debtBeforeCents, creditBeforeCents, ...payment }: BalanceMatch) {
	const { amountCents } = payment;
	return (
		<li className="rounded-md border px-3 py-2 marker:text-xs marker:font-semibold">
			<TransferLine {...payment} verb="pays" />
			{directAmountCents < amountCents && (
				<p className="mt-1 text-xs text-muted-foreground">
					{directAmountCents === 0
						? "New payee after combining debts"
						: `Only ${formatCents(directAmountCents)} owed directly`}
				</p>
			)}
			<dl className="mt-2 grid grid-cols-2 gap-2 border-t pt-2 text-xs tabular-nums">
				<div className="min-w-0 wrap-anywhere">
					<dt className="text-muted-foreground">Debt</dt>
					<dd>{formatCents(debtBeforeCents)} → <strong>{formatCents(debtBeforeCents - amountCents)}</strong></dd>
				</div>
				<div className="min-w-0 wrap-anywhere">
					<dt className="text-muted-foreground">Credit</dt>
					<dd>{formatCents(creditBeforeCents)} → <strong>{formatCents(creditBeforeCents - amountCents)}</strong></dd>
				</div>
			</dl>
		</li>
	);
}

export function BalanceBreakdownDialog({ directDebts, positions, matches }: BalanceCalculation) {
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
					<DialogDescription className="sr-only">
						See how recorded transactions add up to the suggested payments.
					</DialogDescription>
				</DialogHeader>

				<section className="grid min-w-0 gap-2">
					<h3 className="font-semibold">1. Direct debts</h3>
					{directDebts.length === 0 ? (
						<p className="text-muted-foreground">No outstanding debts between pairs.</p>
					) : (
						<>
							<p className="text-xs text-muted-foreground">Who owes whom before combining balances.</p>
							<ul className="grid gap-2 sm:grid-cols-2">
								{directDebts.map((debt) => (
										<li key={`${debt.debtor.id}-${debt.creditor.id}`} className="min-w-0 rounded-md border px-3 py-2">
										<TransferLine {...debt} verb="owes" />
									</li>
								))}
							</ul>
						</>
					)}
				</section>

				<section className="grid min-w-0 gap-2">
					<h3 className="font-semibold">2. Combine each person’s debts and credits</h3>

					{positions.length === 0 ? (
						<p className="text-muted-foreground">
							No recorded transactions between different people.
						</p>
					) : (
						<>
							<p className="text-xs text-muted-foreground">
								Expand a name to see their transactions.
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
					<h3 className="font-semibold">3. Suggested payments</h3>
					{matches.length === 0 ? (
						<p className="text-muted-foreground">No payments needed.</p>
					) : (
						<>
							{matches.some((match) => match.directAmountCents < match.amountCents) && (
								<p className="text-xs text-muted-foreground">
									Split matches what’s left across the group. That can change who you pay.
								</p>
							)}
							<p className="text-xs text-muted-foreground">
								Debt and credit: before → after each payment.
							</p>
							<ol className="list-decimal space-y-2 pl-5">
								{matches.map((match) => (
									<PaymentStep key={`${match.debtor.id}-${match.creditor.id}`} {...match} />
								))}
							</ol>
						</>
					)}
				</section>

				<details className="text-xs text-muted-foreground">
					<summary className="w-fit cursor-pointer rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
						Calculation rules
					</summary>
					<ul className="mt-2 list-disc space-y-1 pl-5">
						<li>Paying for someone adds to your balance and subtracts from theirs. Your own share is skipped.</li>
						<li>Negative expenses (refunds, discounts) work in reverse: they reduce what each person owes the payer.</li>
						<li>Split sorts debts and credits largest first. Each payment covers the smaller amount. When a balance reaches zero, Split moves to the next person on that list.</li>
					</ul>
				</details>
			</DialogContent>
		</Dialog>
	);
}
