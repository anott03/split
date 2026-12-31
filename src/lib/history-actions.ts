"use server";

import { isNull } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { HistoryEntryWire, UndoReceipt } from "@/do/types";
import { requireCurrentUser } from "@/lib/current-user";
import { db, query } from "@/lib/db";
import { callGroupDo } from "@/lib/group-do";
import {
	buildNameMap,
	type HydratedHistoryEntry,
	hydrateHistoryEntries,
} from "@/lib/history";
import { user } from "@/lib/schema";
import {
	type ActionResult,
	decodeInput,
	revalidateHome,
	runServerAction,
} from "@/lib/server-action";
import { logEvent } from "@/lib/telemetry";

const undoHistorySchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	historyEntryId: Schema.String.check(Schema.isMinLength(1)),
});

export async function undoGroupAction(
	input: unknown,
): Promise<ActionResult<UndoReceipt>> {
	return runServerAction(
		"undoGroupAction",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const { groupId, historyEntryId } = yield* decodeInput(
				undoHistorySchema,
				input,
				"Invalid input",
			);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": groupId,
				"split.history.entry_id": historyEntryId,
			});

			const receipt = yield* callGroupDo<UndoReceipt>(
				"undoAction",
				groupId,
				(stub) =>
					stub.undoAction({
						groupId,
						actorUserId: currentUser.id,
						historyEntryId,
					}),
			);

			const attributes = {
				"enduser.id": currentUser.id,
				"split.group.id": groupId,
				"split.history.seq": receipt.seq,
				"split.history.reverts_seq": receipt.undoneSeq,
				"split.history.undone_action_type": receipt.undoneActionType,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Group action undone", attributes);
			yield* revalidateHome;
			return receipt;
		}),
	);
}

const listHistorySchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	limit: Schema.optionalKey(Schema.Number),
	beforeSeq: Schema.optionalKey(Schema.Number),
	placeholderNames: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.String),
	),
});

export async function listGroupHistoryAction(
	input: unknown,
): Promise<
	ActionResult<{ entries: HydratedHistoryEntry[]; hasMore: boolean }>
> {
	return runServerAction(
		"listGroupHistory",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const { groupId, limit, beforeSeq, placeholderNames } =
				yield* decodeInput(listHistorySchema, input, "Invalid input");
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": groupId,
			});

			const result = yield* callGroupDo<{
				entries: HistoryEntryWire[];
				hasMore: boolean;
			}>("listHistory", groupId, (stub) =>
				stub.listHistory({
					groupId,
					actorUserId: currentUser.id,
					limit,
					beforeSeq,
				}),
			);

			const realUsers = yield* query("selectRealUserNames", () =>
				db
					.select({ id: user.id, name: user.name })
					.from(user)
					.where(isNull(user.placeholderGroupId)),
			);
			const placeholders = Object.entries(placeholderNames ?? {}).map(
				([id, name]) => ({ id, name }),
			);
			const nameById = buildNameMap(realUsers, placeholders);
			const entries = hydrateHistoryEntries(result.entries, nameById);
			return { entries, hasMore: result.hasMore };
		}),
	);
}
