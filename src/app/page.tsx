import { connection } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import {
	computeBalances,
	listExpenses,
	listSettlements,
	type UserSummary,
} from "@/lib/expenses";
import {
	listAllUsers,
	listGroupMembers,
	listUserGroups,
	resolveActiveGroup,
} from "@/lib/groups";
import { runEffect } from "@/lib/telemetry";
import { Dashboard } from "@/components/dashboard";
import { NoGroupEmptyState } from "@/components/no-group-empty-state";
import { AccessDenied } from "@/components/access-denied";
import { EmailClaim } from "@/components/email-claim";
import { Effect } from "effect";

const renderHome = Effect.gen(function* () {
	const result = yield* getCurrentUser();
	if (result.status === "unauthenticated") {
		return <AccessDenied reason="unauthenticated" />;
	}
	if (result.status === "sign-up-disabled") {
		return <AccessDenied reason="sign-up-disabled" email={result.email} />;
	}
	if (result.status === "pending-email-claim") {
		return (
			<EmailClaim
				email={result.email}
				ownerName={result.owner.name}
				ownerEmail={result.owner.email}
			/>
		);
	}

	const currentUser: UserSummary = {
		id: result.user.id,
		name: result.user.name,
		email: result.user.email,
	};
	const account = {
		name: result.user.name,
		email: result.user.email,
		pendingEmail: result.user.pendingEmail,
		defaultOpen: result.isNew,
	};

	const { groups, allUsers } = yield* Effect.all(
		{
			groups: listUserGroups(currentUser.id),
			allUsers: listAllUsers(),
		},
		{ concurrency: "unbounded" },
	);
	const activeGroup = yield* resolveActiveGroup(currentUser.id, groups);

	if (!activeGroup) {
		return (
			<NoGroupEmptyState
				currentUser={currentUser}
				allUsers={allUsers}
				account={account}
			/>
		);
	}
	yield* Effect.annotateCurrentSpan("split.group.id", activeGroup.id);

	const { groupMembers, expenses, settlements, balanceCalculation } =
		yield* Effect.all(
			{
				groupMembers: listGroupMembers(activeGroup.id),
				expenses: listExpenses(activeGroup.id),
				settlements: listSettlements(activeGroup.id),
				balanceCalculation: computeBalances(activeGroup.id),
			},
			{ concurrency: "unbounded" },
		);

	return (
		<Dashboard
			currentUser={currentUser}
			account={account}
			allUsers={allUsers}
			groups={groups}
			activeGroup={activeGroup}
			groupMembers={groupMembers}
			expenses={expenses}
			balanceCalculation={balanceCalculation}
			settlements={settlements}
		/>
	);
}).pipe(
	Effect.tapCause((cause) => Effect.logError("Page render failed", cause)),
	Effect.withSpan("page /", {
		kind: "server",
		attributes: { "http.route": "/" },
	}),
);

export default async function Home() {
	// Opt into dynamic rendering before entering Effect, so Next's prerender
	// bailout never surfaces as a traced error.
	await connection();
	return runEffect(renderHome);
}
