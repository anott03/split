"use server";

import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { cookies } from "next/headers";
import type { MutationReceipt, PlaceholderMutationReceipt } from "@/do/types";
import { requireCurrentUser } from "@/lib/current-user";
import { chunkArray, db, query } from "@/lib/db";
import { callGroupDo } from "@/lib/group-do";
import { ACTIVE_GROUP_COOKIE } from "@/lib/groups";
import { user } from "@/lib/schema";
import {
	type ActionResult,
	decodeInput,
	reject,
	requireGroupMember,
	revalidateHome,
	runServerAction,
} from "@/lib/server-action";
import { logEvent } from "@/lib/telemetry";

const setActiveGroupCookie = (groupId: string) =>
	Effect.promise(() => cookies()).pipe(
		Effect.map((cookieStore) =>
			cookieStore.set(ACTIVE_GROUP_COOKIE, groupId, {
				httpOnly: true,
				sameSite: "lax",
				path: "/",
				// 1 year
				maxAge: 60 * 60 * 24 * 365,
			}),
		),
	);

const createGroupSchema = Schema.Struct({
	name: Schema.Trim.check(
		Schema.isMinLength(1, { message: "Name is required" }),
		Schema.isMaxLength(80),
	),
	memberUserIds: Schema.Array(Schema.String).pipe(
		Schema.withDecodingDefault(Effect.succeed([])),
	),
});

export async function createGroupAction(
	input: unknown,
): Promise<ActionResult<{ groupId: string; historyEntryId: string }>> {
	return runServerAction(
		"createGroup",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			yield* Effect.annotateCurrentSpan("enduser.id", currentUser.id);
			const { name, memberUserIds } = yield* decodeInput(
				createGroupSchema,
				input,
			);

			const groupId = crypto.randomUUID();

			// The creator is always a member. Dedupe in case they were also passed
			// in the explicit member list.
			const membershipUserIds = Array.from(
				new Set([currentUser.id, ...memberUserIds]),
			);

			const realUsers = (
				yield* Effect.forEach(chunkArray(membershipUserIds), (chunk) =>
					query("selectRealUsersById", () =>
						db
							.select({ id: user.id })
							.from(user)
							.where(
								and(
									inArray(user.id, chunk),
									isNull(user.placeholderGroupId),
								),
							),
					),
				)
			).flat();
			if (realUsers.length !== membershipUserIds.length) {
				return yield* reject("One or more selected users do not exist");
			}

			const receipt = yield* callGroupDo<MutationReceipt>(
				"initGroup",
				groupId,
				(stub) =>
					stub.initGroup({
						groupId,
						name,
						createdByUserId: currentUser.id,
						memberUserIds: membershipUserIds,
					}),
			);

			// Auto-switch to the just-created group.
			yield* setActiveGroupCookie(groupId);

			const attributes = {
				"split.group.id": groupId,
				"split.group.member_count": membershipUserIds.length,
			};
			yield* Effect.annotateCurrentSpan(attributes);
			yield* logEvent("Group created", attributes);
			yield* revalidateHome;
			return { groupId, historyEntryId: receipt.historyEntryId };
		}),
	);
}

const memberMutationSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	userId: Schema.String.check(Schema.isMinLength(1)),
});

export async function addGroupMemberAction(
	input: unknown,
): Promise<
	ActionResult<
		| { alreadyMember: true }
		| { alreadyMember: false; historyEntryId: string }
	>
> {
	return runServerAction(
		"addGroupMember",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const { groupId, userId } = yield* decodeInput(
				memberMutationSchema,
				input,
				"Invalid input",
			);
			const attributes = {
				"split.group.id": groupId,
				"split.member.id": userId,
			};
			yield* Effect.annotateCurrentSpan({
				...attributes,
				"enduser.id": currentUser.id,
			});

			const [target] = yield* query("selectRealUser", () =>
				db
					.select({ id: user.id })
					.from(user)
					.where(and(eq(user.id, userId), isNull(user.placeholderGroupId)))
					.limit(1),
			);
			if (!target) {
				return yield* reject("User does not exist");
			}

			const receipt = yield* callGroupDo<
				MutationReceipt & { alreadyMember: boolean }
			>("addMember", groupId, (stub) =>
				stub.addMember({
					groupId,
					actorUserId: currentUser.id,
					userId,
				}),
			);

			if (receipt.alreadyMember) {
				yield* Effect.annotateCurrentSpan(
					"split.member.already_member",
					true,
				);
				return { alreadyMember: true as const };
			}

			yield* logEvent("Group member added", attributes);
			yield* revalidateHome;
			return {
				alreadyMember: false as const,
				historyEntryId: receipt.historyEntryId,
			};
		}),
	);
}

export async function removeGroupMemberAction(
	input: unknown,
): Promise<ActionResult<{ historyEntryId: string }>> {
	return runServerAction(
		"removeGroupMember",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const { groupId, userId } = yield* decodeInput(
				memberMutationSchema,
				input,
				"Invalid input",
			);
			const attributes = {
				"split.group.id": groupId,
				"split.member.id": userId,
			};
			yield* Effect.annotateCurrentSpan({
				...attributes,
				"enduser.id": currentUser.id,
			});

			const receipt = yield* callGroupDo<
				MutationReceipt & { isPlaceholder: boolean }
			>("removeMember", groupId, (stub) =>
				stub.removeMember({
					groupId,
					actorUserId: currentUser.id,
					userId,
				}),
			);

			yield* Effect.annotateCurrentSpan(
				"split.member.is_placeholder",
				receipt.isPlaceholder,
			);
			yield* logEvent(
				receipt.isPlaceholder
					? "Placeholder member removed"
					: "Group member removed",
				attributes,
			);
			yield* revalidateHome;
			return { historyEntryId: receipt.historyEntryId };
		}),
	);
}

const addPlaceholderMemberSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	name: Schema.Trim.check(
		Schema.isMinLength(1, { message: "Name is required" }),
		Schema.isMaxLength(80),
	),
});

export async function addPlaceholderMemberAction(
	input: unknown,
): Promise<ActionResult<{ placeholderId: string; historyEntryId: string }>> {
	return runServerAction(
		"addPlaceholderMember",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const { groupId, name } = yield* decodeInput(
				addPlaceholderMemberSchema,
				input,
			);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": groupId,
			});

			const receipt = yield* callGroupDo<PlaceholderMutationReceipt>(
				"addPlaceholder",
				groupId,
				(stub) =>
					stub.addPlaceholder({
						groupId,
						actorUserId: currentUser.id,
						name,
					}),
			);

			const attributes = {
				"split.group.id": groupId,
				"split.member.id": receipt.placeholderId,
			};
			yield* Effect.annotateCurrentSpan(
				"split.member.id",
				receipt.placeholderId,
			);
			yield* logEvent("Placeholder member added", attributes);
			yield* revalidateHome;
			return {
				placeholderId: receipt.placeholderId,
				historyEntryId: receipt.historyEntryId,
			};
		}),
	);
}

const assignPlaceholderSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	placeholderUserId: Schema.String.check(Schema.isMinLength(1)),
	userId: Schema.String.check(Schema.isMinLength(1)),
});

export async function assignPlaceholderAction(
	input: unknown,
): Promise<ActionResult<{ historyEntryId: string }>> {
	return runServerAction(
		"assignPlaceholder",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const { groupId, placeholderUserId, userId } = yield* decodeInput(
				assignPlaceholderSchema,
				input,
				"Invalid input",
			);
			const attributes = {
				"split.group.id": groupId,
				"split.placeholder.id": placeholderUserId,
				"split.member.id": userId,
			};
			yield* Effect.annotateCurrentSpan({
				...attributes,
				"enduser.id": currentUser.id,
			});

			const [target] = yield* query("selectRealUser", () =>
				db
					.select({ id: user.id })
					.from(user)
					.where(and(eq(user.id, userId), isNull(user.placeholderGroupId)))
					.limit(1),
			);
			if (!target) {
				return yield* reject("User does not exist");
			}

			const receipt = yield* callGroupDo<
				MutationReceipt & { addedMember: boolean }
			>("assignPlaceholder", groupId, (stub) =>
				stub.assignPlaceholder({
					groupId,
					actorUserId: currentUser.id,
					placeholderId: placeholderUserId,
					targetUserId: userId,
				}),
			);

			yield* logEvent("Placeholder assigned to user", attributes);
			yield* revalidateHome;
			return { historyEntryId: receipt.historyEntryId };
		}),
	);
}

const setActiveSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
});

export async function setActiveGroupAction(
	input: unknown,
): Promise<ActionResult> {
	return runServerAction(
		"setActiveGroup",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			const { groupId } = yield* decodeInput(
				setActiveSchema,
				input,
				"Invalid input",
			);
			yield* Effect.annotateCurrentSpan({
				"enduser.id": currentUser.id,
				"split.group.id": groupId,
			});

			yield* requireGroupMember(currentUser.id, groupId);
			yield* setActiveGroupCookie(groupId);
			yield* revalidateHome;
		}),
	);
}
