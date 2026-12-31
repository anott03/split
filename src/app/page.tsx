import { connection } from "next/server";
import { getCurrentUser } from "@/lib/current-user";
import type { UserSummary } from "@/lib/expenses";
import { loadGroupDashboard } from "@/lib/group-snapshot";
import {
	listAllUsers,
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
	// The D1 directory projection can lag behind the GroupLedger DO (e.g. the
	// user was just removed in the DO). Try the preferred group first, then the
	// remaining groups, falling back to the empty state instead of a 500.
	const candidateGroups = [
		activeGroup,
		...groups.filter((candidate) => candidate.id !== activeGroup.id),
	];
	const loaded = yield* Effect.gen(function* () {
		for (const candidate of candidateGroups) {
			const attempt = yield* loadGroupDashboard(
				candidate.id,
				currentUser.id,
				allUsers,
			).pipe(
				Effect.map((data) => ({ group: candidate, data })),
				Effect.catchTag("ActionRejected", () => Effect.succeed(null)),
			);
			if (attempt) return attempt;
		}
		return null;
	});

	if (!loaded) {
		return (
			<NoGroupEmptyState
				currentUser={currentUser}
				allUsers={allUsers}
				account={account}
			/>
		);
	}

	yield* Effect.annotateCurrentSpan("split.group.id", loaded.group.id);

	return (
		<Dashboard
			currentUser={currentUser}
			account={account}
			allUsers={allUsers}
			groups={groups}
			activeGroup={loaded.group}
			groupMembers={loaded.data.groupMembers}
			expenses={loaded.data.expenses}
			balanceCalculation={loaded.data.balanceCalculation}
			settlements={loaded.data.settlements}
			history={loaded.data.history}
			hasMoreHistory={loaded.data.hasMoreHistory}
			placeholderNames={loaded.data.placeholderNames}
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
