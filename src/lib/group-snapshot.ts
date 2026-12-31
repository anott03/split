import { inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { GroupSnapshotWire } from "@/do/types";
import {
	calculateBalances,
	type BalanceCalculation,
	type BalanceSplit,
} from "@/lib/balances";
import { chunkArray, db, query } from "@/lib/db";
import type {
	ExpenseRow,
	SettlementRow,
	UserSummary,
} from "@/lib/expenses";
import { callGroupDo } from "@/lib/group-do";
import type { GroupMember } from "@/lib/groups";
import {
	buildNameMap,
	type HydratedHistoryEntry,
	hydrateHistoryEntries,
} from "@/lib/history";
import { user } from "@/lib/schema";

export interface GroupDashboardData {
	groupMembers: GroupMember[];
	placeholderNames: Record<string, string>;
	expenses: ExpenseRow[];
	settlements: SettlementRow[];
	balanceCalculation: BalanceCalculation;
	history: HydratedHistoryEntry[];
	hasMoreHistory: boolean;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function loadGroupDashboard(
	groupId: string,
	actorUserId: string,
	allUsers: readonly UserSummary[],
) {
	return Effect.gen(function* () {
		const snapshot = yield* callGroupDo<GroupSnapshotWire>(
			"getGroupSnapshot",
			groupId,
			(stub) =>
				stub.getGroupSnapshot({
					groupId,
					actorUserId,
					historyLimit: 50,
				}),
		);

		const realUsersMap = new Map<string, UserSummary>();
		for (const summary of allUsers) {
			realUsersMap.set(summary.id, summary);
		}

		const missingIds = snapshot.referencedRealUserIds.filter(
			(id) => !realUsersMap.has(id),
		);
		if (missingIds.length > 0) {
			const missingUsers = (
				yield* Effect.forEach(chunkArray(missingIds), (chunk) =>
					query("selectMissingUsersById", () =>
						db
							.select({
								id: user.id,
								name: user.name,
								email: user.email,
							})
							.from(user)
							.where(inArray(user.id, chunk)),
					),
				)
			).flat();
			for (const summary of missingUsers) {
				realUsersMap.set(summary.id, summary);
			}
		}

		const userSummaryById = new Map<string, UserSummary>(realUsersMap);
		for (const placeholder of snapshot.placeholders) {
			userSummaryById.set(placeholder.id, {
				id: placeholder.id,
				name: placeholder.name,
				email: "",
			});
		}

		const summaryFor = (id: string): UserSummary =>
			userSummaryById.get(id) ?? {
				id,
				name: "Unknown user",
				email: "",
			};

		const groupMembers: GroupMember[] = [
			...snapshot.activeMemberIds.map((id) => {
				const summary = summaryFor(id);
				return {
					id: summary.id,
					name: summary.name,
					email: summary.email,
					isPlaceholder: false,
				};
			}),
			...snapshot.placeholders
				.filter((placeholder) => placeholder.status === "active")
				.map((placeholder) => ({
					id: placeholder.id,
					name: placeholder.name,
					email: "",
					isPlaceholder: true,
				})),
		].sort((a, b) => a.name.localeCompare(b.name));

		const placeholderNames: Record<string, string> = {};
		for (const placeholder of snapshot.placeholders) {
			placeholderNames[placeholder.id] = placeholder.name;
		}

		const expenses: ExpenseRow[] = snapshot.expenses
			.filter((e) => e.kind === "expense")
			.sort((a, b) => b.createdAt - a.createdAt)
			.map((e) => ({
				id: e.id,
				description: e.description,
				amountCents: e.amountCents,
				createdAt: new Date(e.createdAt),
				paidBy: summaryFor(e.paidById),
				splits: e.splits
					.map((split) => ({
						user: summaryFor(split.participantId),
						amountCents: split.amountCents,
					}))
					.sort((a, b) => a.user.name.localeCompare(b.user.name)),
			}));

		const settlements: SettlementRow[] = snapshot.expenses
			.filter((e) => e.kind === "settlement" && e.splits.length > 0)
			.sort((a, b) => b.createdAt - a.createdAt)
			.map((e) => ({
				id: e.id,
				amountCents: e.amountCents,
				createdAt: new Date(e.createdAt),
				from: summaryFor(e.paidById),
				to: summaryFor(e.splits[0].participantId),
			}));

		const balanceSplits: BalanceSplit[] = snapshot.expenses
			.flatMap((e) =>
				e.splits
					.filter((split) => split.participantId !== e.paidById)
					.map((split): BalanceSplit => {
						const paidBy = summaryFor(e.paidById);
						const shareFor = summaryFor(split.participantId);
						return {
							transactionId: e.id,
							kind: e.kind,
							description: e.description,
							createdAt: new Date(e.createdAt),
							paidBy: { id: paidBy.id, name: paidBy.name },
							shareFor: { id: shareFor.id, name: shareFor.name },
							amountCents: split.amountCents,
						};
					}),
			)
			.sort(
				(a, b) =>
					compareStrings(a.paidBy.id, b.paidBy.id) ||
					compareStrings(a.shareFor.id, b.shareFor.id) ||
					compareStrings(a.transactionId, b.transactionId),
			);
		const balanceCalculation = calculateBalances(balanceSplits);

		const history = hydrateHistoryEntries(
			snapshot.history,
			buildNameMap(
				Array.from(realUsersMap.values()),
				snapshot.placeholders,
			),
		);

		return {
			groupMembers,
			placeholderNames,
			expenses,
			settlements,
			balanceCalculation,
			history,
			hasMoreHistory: snapshot.hasMoreHistory,
		} satisfies GroupDashboardData;
	}).pipe(
		Effect.withSpan("loadGroupDashboard", {
			attributes: {
				"split.group.id": groupId,
				"enduser.id": actorUserId,
			},
		}),
	);
}
