"use server";

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { cookies } from "next/headers";
import { requireCurrentUser } from "@/lib/current-user";
import { db, query } from "@/lib/db";
import { expense, expenseSplit, group, groupMember, user } from "@/lib/schema";
import { ACTIVE_GROUP_COOKIE, isGroupMember } from "@/lib/groups";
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
): Promise<ActionResult<{ groupId: string }>> {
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
			const now = new Date();

			// The creator is always a member. Dedupe in case they were also passed
			// in the explicit member list.
			const membershipUserIds = Array.from(
				new Set([currentUser.id, ...memberUserIds]),
			);

			const realUsers = yield* query("selectRealUsersById", () =>
				db
					.select({ id: user.id })
					.from(user)
					.where(
						and(
							inArray(user.id, membershipUserIds),
							isNull(user.placeholderGroupId),
						),
					),
			);
			if (realUsers.length !== membershipUserIds.length) {
				return yield* reject("One or more selected users do not exist");
			}

			yield* query("insertGroup", () =>
				db.batch([
					db.insert(group).values({
						id: groupId,
						name,
						createdByUserId: currentUser.id,
						createdAt: now,
						updatedAt: now,
					}),
					...membershipUserIds.map((userId) =>
						db.insert(groupMember).values({
							id: crypto.randomUUID(),
							groupId,
							userId,
							joinedAt: now,
						}),
					),
				] as never),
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
			return { groupId };
		}),
	);
}

const memberMutationSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	userId: Schema.String.check(Schema.isMinLength(1)),
});

export async function addGroupMemberAction(
	input: unknown,
): Promise<ActionResult> {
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

			// Authorization: the caller must already be a member of the group.
			yield* requireGroupMember(currentUser.id, groupId);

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

			// Idempotent: if already a member, nothing to do.
			if (yield* isGroupMember(userId, groupId)) {
				yield* Effect.annotateCurrentSpan("split.member.already_member", true);
				return;
			}

			yield* query("insertGroupMember", () =>
				db.insert(groupMember).values({
					id: crypto.randomUUID(),
					groupId,
					userId,
					joinedAt: new Date(),
				}),
			);

			yield* logEvent("Group member added", attributes);
			yield* revalidateHome;
		}),
	);
}

export async function removeGroupMemberAction(
	input: unknown,
): Promise<ActionResult> {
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

			yield* requireGroupMember(currentUser.id, groupId);

			const [target] = yield* query("selectUser", () =>
				db
					.select({ placeholderGroupId: user.placeholderGroupId })
					.from(user)
					.where(eq(user.id, userId))
					.limit(1),
			);
			if (!target) {
				return yield* reject("User does not exist");
			}

			const isPlaceholder = target.placeholderGroupId !== null;
			yield* Effect.annotateCurrentSpan(
				"split.member.is_placeholder",
				isPlaceholder,
			);

			if (isPlaceholder) {
				if (target.placeholderGroupId !== groupId) {
					return yield* reject("User is not a member of this group");
				}
				const references = yield* query("selectPlaceholderReferences", () =>
					db
						.select({ id: expense.id })
						.from(expense)
						.leftJoin(expenseSplit, eq(expenseSplit.expenseId, expense.id))
						.where(
							or(
								eq(expense.paidByUserId, userId),
								eq(expenseSplit.userId, userId),
							),
						)
						.limit(1),
				);
				if (references.length > 0) {
					return yield* reject(
						"This person is part of existing transactions. Assign them to a user instead.",
					);
				}
				yield* query("deletePlaceholderUser", () =>
					db.delete(user).where(eq(user.id, userId)),
				);
				yield* logEvent("Placeholder member removed", attributes);
				yield* revalidateHome;
				return;
			}

			const realMemberRows = yield* query("selectRealGroupMembers", () =>
				db
					.select({ id: groupMember.id })
					.from(groupMember)
					.innerJoin(user, eq(user.id, groupMember.userId))
					.where(
						and(
							eq(groupMember.groupId, groupId),
							isNull(user.placeholderGroupId),
						),
					),
			);
			if (realMemberRows.length <= 1) {
				return yield* reject("Cannot remove the last member of a group");
			}

			yield* query("deleteGroupMember", () =>
				db
					.delete(groupMember)
					.where(
						and(
							eq(groupMember.groupId, groupId),
							eq(groupMember.userId, userId),
						),
					),
			);

			yield* logEvent("Group member removed", attributes);
			yield* revalidateHome;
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
): Promise<ActionResult> {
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

			yield* requireGroupMember(currentUser.id, groupId);

			const userId = crypto.randomUUID();
			const now = new Date();

			yield* query("insertPlaceholderMember", () =>
				db.batch([
					db.insert(user).values({
						id: userId,
						name,
						email: `placeholder+${userId}@split.invalid`,
						placeholderGroupId: groupId,
						createdAt: now,
						updatedAt: now,
					}),
					db.insert(groupMember).values({
						id: crypto.randomUUID(),
						groupId,
						userId,
						joinedAt: now,
					}),
				]),
			);

			yield* Effect.annotateCurrentSpan("split.member.id", userId);
			yield* logEvent("Placeholder member added", {
				"split.group.id": groupId,
				"split.member.id": userId,
			});
			yield* revalidateHome;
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
): Promise<ActionResult> {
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

			yield* requireGroupMember(currentUser.id, groupId);

			const [placeholder] = yield* query("selectPlaceholder", () =>
				db
					.select({ id: user.id })
					.from(user)
					.where(
						and(
							eq(user.id, placeholderUserId),
							eq(user.placeholderGroupId, groupId),
						),
					)
					.limit(1),
			);
			if (!placeholder) {
				return yield* reject("Placeholder not found in this group");
			}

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

			yield* query("mergePlaceholder", () =>
				db.batch([
					db
						.insert(groupMember)
						.values({
							id: crypto.randomUUID(),
							groupId,
							userId,
							joinedAt: new Date(),
						})
						.onConflictDoNothing(),
					db.run(sql`
						UPDATE expense_split
						SET amount_cents = amount_cents + (
							SELECT p.amount_cents FROM expense_split p
							WHERE p.expense_id = expense_split.expense_id
								AND p.user_id = ${placeholderUserId}
						)
						WHERE user_id = ${userId}
							AND expense_id IN (
								SELECT expense_id FROM expense_split WHERE user_id = ${placeholderUserId}
							)
					`),
					db.run(sql`
						DELETE FROM expense_split
						WHERE user_id = ${placeholderUserId}
							AND expense_id IN (
								SELECT expense_id FROM expense_split WHERE user_id = ${userId}
							)
					`),
					db
						.update(expenseSplit)
						.set({ userId })
						.where(eq(expenseSplit.userId, placeholderUserId)),
					db
						.update(expense)
						.set({ paidByUserId: userId })
						.where(eq(expense.paidByUserId, placeholderUserId)),
					db.run(sql`
						DELETE FROM expense
						WHERE kind = 'settlement'
							AND paid_by_user_id = ${userId}
							AND id IN (
								SELECT expense_id FROM expense_split WHERE user_id = ${userId}
							)
					`),
					db.delete(user).where(eq(user.id, placeholderUserId)),
				]),
			);

			yield* logEvent("Placeholder assigned to user", attributes);
			yield* revalidateHome;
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
