import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { group } from "@/lib/schema";
import { isGroupMember, listGroupMembers } from "@/lib/groups";
import { computeBalances, listExpenses, listSettlements } from "@/lib/expenses";
import { exportGroupResponse } from "@/lib/group-export";

export async function GET(request: Request, context: { params: Promise<{ groupId: string }> }) {
	const { groupId } = await context.params;
	return exportGroupResponse(groupId, {
		getUserId: async () => (await auth.api.getSession({ headers: request.headers }))?.user.id ?? null,
		isMember: (userId, id) => Effect.runPromise(isGroupMember(userId, id)),
		loadData: async (id) => {
			const [target] = await db.select().from(group).where(eq(group.id, id)).limit(1);
			if (!target) return null;
			const [members, expenses, settlements, balances] = await Promise.all([
				Effect.runPromise(listGroupMembers(id)),
				Effect.runPromise(listExpenses(id)),
				Effect.runPromise(listSettlements(id)),
				Effect.runPromise(computeBalances(id)),
			]);
			return { group: target, members, expenses, settlements, balances };
		},
	});
}
