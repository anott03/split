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
import { Dashboard } from "@/components/dashboard";
import { NoGroupEmptyState } from "@/components/no-group-empty-state";
import { AccessDenied } from "@/components/access-denied";
import { Effect } from "effect";

export default async function Home() {
	const result = await getCurrentUser();
	if (result.status === "unauthenticated") {
		return <AccessDenied reason="unauthenticated" />;
	}
	if (result.status === "sign-up-disabled") {
		return <AccessDenied reason="sign-up-disabled" email={result.email} />;
	}

	const currentUser: UserSummary = result.user;

	const { activeGroup, groups, allUsers } = await Effect.runPromise(
        Effect.gen(function* () {
            const { groups, allUsers } = yield* Effect.all({
                groups: listUserGroups(currentUser.id),
                allUsers: listAllUsers(),
            }, { concurrency: "unbounded" });
            const activeGroup = yield* resolveActiveGroup(currentUser.id, groups);
            return { activeGroup, groups, allUsers };
        })
    );

	if (!activeGroup) {
		return (
			<NoGroupEmptyState currentUser={currentUser} allUsers={allUsers} />
		);
	}

	const { groupMembers, expenses, settlements, balances } = await Effect.runPromise(
        Effect.all({
            groupMembers: listGroupMembers(activeGroup.id),
            expenses: listExpenses(activeGroup.id),
            settlements: listSettlements(activeGroup.id),
            balances: computeBalances(activeGroup.id),
        }, { concurrency: "unbounded" })
	);

	return (
		<Dashboard
			currentUser={currentUser}
			allUsers={allUsers}
			groups={groups}
			activeGroup={activeGroup}
			groupMembers={groupMembers}
			expenses={expenses}
			balances={balances}
			settlements={settlements}
		/>
	);
}
