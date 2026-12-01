import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { listExpenses, listSettlements } from "@/lib/expenses";
import { buildGroupCsv } from "@/lib/export";
import { isGroupMember } from "@/lib/groups";
import { group } from "@/lib/schema";

export async function GET(
	request: Request,
	{ params }: { params: Promise<{ groupId: string }> },
) {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		return new Response("Unauthorized", { status: 401 });
	}

	const { groupId } = await params;
	const isMember = await Effect.runPromise(
		isGroupMember(session.user.id, groupId),
	);
	if (!isMember) {
		return new Response("Not found", { status: 404 });
	}

	const { groupRows, expenses, settlements } = await Effect.runPromise(
		Effect.all(
			{
				groupRows: Effect.promise(() =>
					db
						.select({ name: group.name })
						.from(group)
						.where(eq(group.id, groupId))
						.limit(1),
				),
				expenses: listExpenses(groupId),
				settlements: listSettlements(groupId),
			},
			{ concurrency: "unbounded" },
		),
	);

	const slug =
		(groupRows[0]?.name ?? "group")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "group";
	const date = new Date().toISOString().slice(0, 10);

	return new Response(buildGroupCsv(expenses, settlements), {
		headers: {
			"Content-Type": "text/csv; charset=utf-8",
			"Content-Disposition": `attachment; filename="${slug}-${date}.csv"`,
			"Cache-Control": "no-store",
		},
	});
}
