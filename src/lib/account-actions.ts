"use server";

import { and, eq, gt, ne, sql } from "drizzle-orm";
import { Result, Schema } from "effect";
import { revalidatePath } from "next/cache";
import {
	PENDING_EMAIL_TTL_MS,
	findPendingEmailOwner,
	requireCurrentUser,
	resolveSignedInEmail,
} from "@/lib/current-user";
import { db } from "@/lib/db";
import type { ActionResult } from "@/lib/groups-actions";
import { firstIssueMessage } from "@/lib/parse-input";
import { user } from "@/lib/schema";

const updateNameSchema = Schema.Struct({
	name: Schema.Trim.check(
		Schema.isMinLength(1, { message: "Name is required" }),
		Schema.isMaxLength(80, { message: "Name must be 80 characters or fewer" }),
	),
});

const requestEmailChangeSchema = Schema.Struct({
	email: Schema.Trim.check(
		Schema.isMaxLength(254, { message: "Email is too long" }),
		Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, {
			message: "Enter a valid email address",
		}),
	),
});

export async function updateNameAction(
	input: typeof updateNameSchema.Encoded,
): Promise<ActionResult> {
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(updateNameSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: firstIssueMessage(parsed.failure) };
	}

	await db
		.update(user)
		.set({ name: parsed.success.name, updatedAt: new Date() })
		.where(eq(user.id, currentUser.id));

	revalidatePath("/");
	return { ok: true };
}

export async function requestEmailChangeAction(
	input: typeof requestEmailChangeSchema.Encoded,
): Promise<ActionResult> {
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	const parsed = Schema.decodeUnknownResult(requestEmailChangeSchema)(input);
	if (Result.isFailure(parsed)) {
		return { ok: false, error: firstIssueMessage(parsed.failure) };
	}
	const email = parsed.success.email.toLowerCase();

	if (email === currentUser.email.toLowerCase()) {
		return { ok: false, error: "That is already your email" };
	}

	const [taken] = await db
		.select({ id: user.id })
		.from(user)
		.where(sql`lower(${user.email}) = ${email}`)
		.limit(1);
	if (taken) {
		return { ok: false, error: "That email is already used by another account" };
	}

	const [claimed] = await db
		.select({ id: user.id })
		.from(user)
		.where(
			and(
				sql`lower(${user.pendingEmail}) = ${email}`,
				gt(user.pendingEmailExpiresAt, new Date()),
				ne(user.id, currentUser.id),
			),
		)
		.limit(1);
	if (claimed) {
		return {
			ok: false,
			error: "Another account is already switching to that email",
		};
	}

	await db
		.update(user)
		.set({
			pendingEmail: email,
			pendingEmailExpiresAt: new Date(Date.now() + PENDING_EMAIL_TTL_MS),
			updatedAt: new Date(),
		})
		.where(eq(user.id, currentUser.id));

	revalidatePath("/");
	return { ok: true };
}

export async function cancelEmailChangeAction(): Promise<ActionResult> {
	let currentUser;
	try {
		currentUser = await requireCurrentUser();
	} catch {
		return { ok: false, error: "Not authenticated" };
	}

	await db
		.update(user)
		.set({ pendingEmail: null, pendingEmailExpiresAt: null })
		.where(eq(user.id, currentUser.id));

	revalidatePath("/");
	return { ok: true };
}

export async function confirmEmailClaimAction(): Promise<ActionResult> {
	const email = await resolveSignedInEmail();
	if (!email) return { ok: false, error: "Not authenticated" };

	const owner = await findPendingEmailOwner(email);
	if (!owner) {
		return {
			ok: false,
			error: "This email change has expired. Request it again from settings.",
		};
	}

	const [taken] = await db
		.select({ id: user.id })
		.from(user)
		.where(sql`lower(${user.email}) = ${email}`)
		.limit(1);
	if (taken) {
		return { ok: false, error: "That email is already used by another account" };
	}

	await db
		.update(user)
		.set({
			email,
			emailVerified: true,
			pendingEmail: null,
			pendingEmailExpiresAt: null,
			updatedAt: new Date(),
		})
		.where(eq(user.id, owner.id));

	revalidatePath("/");
	return { ok: true };
}

export async function declineEmailClaimAction(): Promise<ActionResult> {
	const email = await resolveSignedInEmail();
	if (!email) return { ok: false, error: "Not authenticated" };

	await db
		.update(user)
		.set({ pendingEmail: null, pendingEmailExpiresAt: null })
		.where(sql`lower(${user.pendingEmail}) = ${email}`);

	revalidatePath("/");
	return { ok: true };
}
