import { and, eq, inArray, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { DoResult } from "@/do/types";
import { group, groupMember, user } from "@/lib/schema";
import type { McpEnv } from "../../alchemy.run";

type GroupNamespace = McpEnv["GROUP_LEDGER"];

function groupData<T>(result: DoResult<T>): T | null {
	if (result.ok) return result.data;
	if (result.code === "NOT_MEMBER" || result.code === "NOT_FOUND") return null;
	throw new Error(`GroupLedger read rejected: ${result.code}`);
}

export async function listGroups(
	db: D1Database,
	namespace: GroupNamespace,
	userId: string,
	{ limit, offset }: { limit: number; offset: number },
) {
	const candidates = await drizzle(db)
		.select({ id: group.id })
		.from(group)
		.innerJoin(
			groupMember,
			and(eq(groupMember.groupId, group.id), eq(groupMember.userId, userId)),
		)
		.orderBy(group.id)
		.limit(limit + 1)
		.offset(offset);

	const page = candidates.slice(0, limit);
	const groups = await Promise.all(
		page.map(async ({ id }) => {
			const stub = namespace.get(namespace.idFromName(id));
			return groupData(await stub.getGroupSummary({ groupId: id, actorUserId: userId }));
		}),
	);
	// Advance past stale candidates without returning their IDs, even for an empty page.
	return {
		groups: groups.filter((entry) => entry !== null),
		nextOffset: candidates.length > limit ? offset + page.length : null,
	};
}

export async function listTransactions(
	db: D1Database,
	namespace: GroupNamespace,
	userId: string,
	{ groupId, limit, before }: {
		groupId: string;
		limit: number;
		before?: { createdAt: string; id: string };
	},
) {
	const stub = namespace.get(namespace.idFromName(groupId));
	const result = groupData(await stub.listGroupTransactions({
		groupId,
		actorUserId: userId,
		limit,
		before: before && { id: before.id, createdAt: Date.parse(before.createdAt) },
	}));
	if (!result) return null;

	const names = new Map(result.placeholders.map(({ id, name }) => [id, name]));
	const realPayerIds = [...new Set(result.transactions
		.map(({ paidById }) => paidById)
		.filter((id) => !names.has(id)))];
	const database = drizzle(db);
	// Keep each statement below D1's bound-parameter limit.
	const chunkSize = 80;
	for (let start = 0; start < realPayerIds.length; start += chunkSize) {
		const rows = await database
			.select({ id: user.id, name: user.name })
			.from(user)
			.where(and(
				inArray(user.id, realPayerIds.slice(start, start + chunkSize)),
				isNull(user.placeholderGroupId),
			));
		for (const { id, name } of rows) names.set(id, name);
	}
	return {
		transactions: result.transactions.map(({ paidById, createdAt, ...transaction }) => ({
			...transaction,
			createdAt: new Date(createdAt).toISOString(),
			paidBy: { id: paidById, name: names.get(paidById) ?? "Unknown user" },
		})),
		nextBefore: result.nextBefore && {
			id: result.nextBefore.id,
			createdAt: new Date(result.nextBefore.createdAt).toISOString(),
		},
	};
}
