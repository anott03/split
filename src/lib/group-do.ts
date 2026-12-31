import { getCloudflareContext } from "@opennextjs/cloudflare";
import { Data, Effect } from "effect";
import type { DoResult } from "@/do/types";
import type { GroupLedger } from "@/do/worker";
import { type ActionRejected, reject } from "@/lib/server-action";

export class GroupDoError extends Data.TaggedError("GroupDoError")<{
	readonly operation: string;
	readonly groupId: string;
	readonly cause: unknown;
}> {}

export function getGroupLedgerStub(
	groupId: string,
): DurableObjectStub<GroupLedger> {
	const namespace = getCloudflareContext().env.GROUP_LEDGER;
	return namespace.get(namespace.idFromName(groupId));
}

/**
 * Calls a GroupLedger DO RPC method inside a client span, returning the raw
 * `DoResult` (including expected `{ ok: false, error }` failures).
 */
export function callGroupDoRaw<T>(
	operation: string,
	groupId: string,
	run: (stub: DurableObjectStub<GroupLedger>) => Promise<DoResult<T>>,
): Effect.Effect<DoResult<T>, GroupDoError> {
	return Effect.tryPromise({
		try: () => run(getGroupLedgerStub(groupId)),
		catch: (cause) => new GroupDoError({ operation, groupId, cause }),
	}).pipe(
		Effect.withSpan(`DO GroupLedger.${operation}`, {
			kind: "client",
			attributes: {
				"rpc.system": "cloudflare-do",
				"rpc.service": "GroupLedger",
				"rpc.method": operation,
				"split.group.id": groupId,
			},
		}),
	);
}

/**
 * Calls a GroupLedger DO RPC method, mapping expected DO rejections to
 * `ActionRejected` (user-facing errors) and returning `data` on success.
 */
export function callGroupDo<T>(
	operation: string,
	groupId: string,
	run: (stub: DurableObjectStub<GroupLedger>) => Promise<DoResult<T>>,
): Effect.Effect<T, GroupDoError | ActionRejected> {
	return callGroupDoRaw(operation, groupId, run).pipe(
		Effect.flatMap((result) =>
			result.ok ? Effect.succeed(result.data) : Effect.fail(reject(result.error)),
		),
	);
}
