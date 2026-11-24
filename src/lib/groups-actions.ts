"use server";

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect, Result, Schema } from "effect";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireCurrentUser } from "@/lib/current-user";
import { db } from "@/lib/db";
import { expense, expenseSplit, group, groupMember, user } from "@/lib/schema";
import { ACTIVE_GROUP_COOKIE, isGroupMember } from "@/lib/groups";
import { firstIssueMessage } from "@/lib/parse-input";

export type ActionResult<T = undefined> =
	| { ok: true; data?: T }
	| { ok: false; error: string };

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
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(createGroupSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: firstIssueMessage(parsed.failure) };
	}
	const { name, memberUserIds } = parsed.success;

	const groupId = crypto.randomUUID();
	const now = new Date();

	// The creator is always a member. Dedupe in case they were also passed in
	// the explicit member list.
	const membershipUserIds = Array.from(
		new Set([currentUser.id, ...memberUserIds]),
	);

	const realUsers = await db
		.select({ id: user.id })
		.from(user)
		.where(
			and(inArray(user.id, membershipUserIds), isNull(user.placeholderGroupId)),
		);
	if (realUsers.length !== membershipUserIds.length) {
		return { ok: false, error: "One or more selected users do not exist" };
	}

	await db.batch([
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
	] as never);

	// Auto-switch to the just-created group.
	const cookieStore = await cookies();
	cookieStore.set(ACTIVE_GROUP_COOKIE, groupId, {
		httpOnly: true,
		sameSite: "lax",
		path: "/",
		// 1 year
		maxAge: 60 * 60 * 24 * 365,
	});

	revalidatePath("/");
	return { ok: true, data: { groupId } };
}

const memberMutationSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	userId: Schema.String.check(Schema.isMinLength(1)),
});

export async function addGroupMemberAction(
	input: unknown,
): Promise<ActionResult> {
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(memberMutationSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: "Invalid input" };
	}
	const { groupId, userId } = parsed.success;

	// Authorization: the caller must already be a member of the group.
	if (!(await Effect.runPromise(isGroupMember(currentUser.id, groupId)))) {
		return { ok: false, error: "You are not a member of this group" };
	}

	const targetExists = await db
		.select({ id: user.id })
		.from(user)
		.where(and(eq(user.id, userId), isNull(user.placeholderGroupId)))
		.limit(1);
	if (targetExists.length === 0) {
		return { ok: false, error: "User does not exist" };
	}

	// Idempotent: if already a member, nothing to do.
	if (await Effect.runPromise(isGroupMember(userId, groupId))) {
		return { ok: true };
	}

	await db.insert(groupMember).values({
		id: crypto.randomUUID(),
		groupId,
		userId,
		joinedAt: new Date(),
	});

	revalidatePath("/");
	return { ok: true };
}

export async function removeGroupMemberAction(
	input: unknown,
): Promise<ActionResult> {
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(memberMutationSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: "Invalid input" };
	}
	const { groupId, userId } = parsed.success;

	if (!(await Effect.runPromise(isGroupMember(currentUser.id, groupId)))) {
		return { ok: false, error: "You are not a member of this group" };
	}

	const [target] = await db
		.select({ placeholderGroupId: user.placeholderGroupId })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	if (!target) {
		return { ok: false, error: "User does not exist" };
	}

	if (target.placeholderGroupId !== null) {
		if (target.placeholderGroupId !== groupId) {
			return { ok: false, error: "User is not a member of this group" };
		}
		const references = await db
			.select({ id: expense.id })
			.from(expense)
			.leftJoin(expenseSplit, eq(expenseSplit.expenseId, expense.id))
			.where(
				or(eq(expense.paidByUserId, userId), eq(expenseSplit.userId, userId)),
			)
			.limit(1);
		if (references.length > 0) {
			return {
				ok: false,
				error:
					"This person is part of existing transactions. Assign them to a user instead.",
			};
		}
		await db.delete(user).where(eq(user.id, userId));
		revalidatePath("/");
		return { ok: true };
	}

	const realMemberRows = await db
		.select({ id: groupMember.id })
		.from(groupMember)
		.innerJoin(user, eq(user.id, groupMember.userId))
		.where(and(eq(groupMember.groupId, groupId), isNull(user.placeholderGroupId)));
	if (realMemberRows.length <= 1) {
		return {
			ok: false,
			error: "Cannot remove the last member of a group",
		};
	}

	await db
		.delete(groupMember)
		.where(
			and(eq(groupMember.groupId, groupId), eq(groupMember.userId, userId)),
		);

	revalidatePath("/");
	return { ok: true };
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
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(addPlaceholderMemberSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: firstIssueMessage(parsed.failure) };
	}
	const { groupId, name } = parsed.success;

	if (!(await Effect.runPromise(isGroupMember(currentUser.id, groupId)))) {
		return { ok: false, error: "You are not a member of this group" };
	}

	const userId = crypto.randomUUID();
	const now = new Date();

	await db.batch([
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
	]);

	revalidatePath("/");
	return { ok: true };
}

const assignPlaceholderSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
	placeholderUserId: Schema.String.check(Schema.isMinLength(1)),
	userId: Schema.String.check(Schema.isMinLength(1)),
});

export async function assignPlaceholderAction(
	input: unknown,
): Promise<ActionResult> {
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(assignPlaceholderSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: "Invalid input" };
	}
	const { groupId, placeholderUserId, userId } = parsed.success;

	if (!(await Effect.runPromise(isGroupMember(currentUser.id, groupId)))) {
		return { ok: false, error: "You are not a member of this group" };
	}

	const placeholder = await db
		.select({ id: user.id })
		.from(user)
		.where(
			and(eq(user.id, placeholderUserId), eq(user.placeholderGroupId, groupId)),
		)
		.limit(1);
	if (placeholder.length === 0) {
		return { ok: false, error: "Placeholder not found in this group" };
	}

	const target = await db
		.select({ id: user.id })
		.from(user)
		.where(and(eq(user.id, userId), isNull(user.placeholderGroupId)))
		.limit(1);
	if (target.length === 0) {
		return { ok: false, error: "User does not exist" };
	}

	await db.batch([
		db.insert(groupMember)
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
		db.update(expenseSplit)
			.set({ userId })
			.where(eq(expenseSplit.userId, placeholderUserId)),
		db.update(expense)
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
	]);

	revalidatePath("/");
	return { ok: true };
}

const setActiveSchema = Schema.Struct({
	groupId: Schema.String.check(Schema.isMinLength(1)),
});

export async function setActiveGroupAction(
	input: unknown,
): Promise<ActionResult> {
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(setActiveSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: "Invalid input" };
	}
	const { groupId } = parsed.success;

	if (!(await Effect.runPromise(isGroupMember(currentUser.id, groupId)))) {
		return { ok: false, error: "You are not a member of this group" };
	}

	const cookieStore = await cookies();
	cookieStore.set(ACTIVE_GROUP_COOKIE, groupId, {
		httpOnly: true,
		sameSite: "lax",
		path: "/",
		maxAge: 60 * 60 * 24 * 365,
	});

	revalidatePath("/");
	return { ok: true };
}
