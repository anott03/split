"use server";

import { and, eq, gt, ne, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
	NotAuthenticated,
	PENDING_EMAIL_TTL_MS,
	findPendingEmailOwner,
	requireCurrentUser,
	resolveSignedInEmail,
} from "@/lib/current-user";
import { db, query } from "@/lib/db";
import { user } from "@/lib/schema";
import {
	type ActionResult,
	decodeInput,
	reject,
	revalidateHome,
	runServerAction,
} from "@/lib/server-action";
import { logEvent } from "@/lib/telemetry";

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

const findUserIdByEmail = (email: string) =>
	query("selectUserByEmail", () =>
		db
			.select({ id: user.id })
			.from(user)
			.where(sql`lower(${user.email}) = ${email}`)
			.limit(1),
	);

const requireSignedInEmail = resolveSignedInEmail.pipe(
	Effect.flatMap((email) =>
		email ? Effect.succeed(email) : Effect.fail(new NotAuthenticated()),
	),
);

export async function updateNameAction(
	input: typeof updateNameSchema.Encoded,
): Promise<ActionResult> {
	return runServerAction(
		"updateName",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			yield* Effect.annotateCurrentSpan("enduser.id", currentUser.id);
			const { name } = yield* decodeInput(updateNameSchema, input);

			yield* query("updateUserName", () =>
				db
					.update(user)
					.set({ name, updatedAt: new Date() })
					.where(eq(user.id, currentUser.id)),
			);

			yield* logEvent("Account name updated", { "enduser.id": currentUser.id });
			yield* revalidateHome;
		}),
	);
}

export async function requestEmailChangeAction(
	input: typeof requestEmailChangeSchema.Encoded,
): Promise<ActionResult> {
	return runServerAction(
		"requestEmailChange",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			yield* Effect.annotateCurrentSpan("enduser.id", currentUser.id);
			const decoded = yield* decodeInput(requestEmailChangeSchema, input);
			const email = decoded.email.toLowerCase();

			if (email === currentUser.email.toLowerCase()) {
				return yield* reject("That is already your email");
			}

			const [taken] = yield* findUserIdByEmail(email);
			if (taken) {
				return yield* reject("That email is already used by another account");
			}

			const [claimed] = yield* query("selectPendingEmailClaim", () =>
				db
					.select({ id: user.id })
					.from(user)
					.where(
						and(
							sql`lower(${user.pendingEmail}) = ${email}`,
							gt(user.pendingEmailExpiresAt, new Date()),
							ne(user.id, currentUser.id),
						),
					)
					.limit(1),
			);
			if (claimed) {
				return yield* reject(
					"Another account is already switching to that email",
				);
			}

			yield* query("setPendingEmail", () =>
				db
					.update(user)
					.set({
						pendingEmail: email,
						pendingEmailExpiresAt: new Date(Date.now() + PENDING_EMAIL_TTL_MS),
						updatedAt: new Date(),
					})
					.where(eq(user.id, currentUser.id)),
			);

			yield* logEvent("Email change requested", {
				"enduser.id": currentUser.id,
			});
			yield* revalidateHome;
		}),
	);
}

export async function cancelEmailChangeAction(): Promise<ActionResult> {
	return runServerAction(
		"cancelEmailChange",
		Effect.gen(function* () {
			const currentUser = yield* requireCurrentUser;
			yield* Effect.annotateCurrentSpan("enduser.id", currentUser.id);

			yield* query("clearPendingEmail", () =>
				db
					.update(user)
					.set({ pendingEmail: null, pendingEmailExpiresAt: null })
					.where(eq(user.id, currentUser.id)),
			);

			yield* logEvent("Email change cancelled", {
				"enduser.id": currentUser.id,
			});
			yield* revalidateHome;
		}),
	);
}

export async function confirmEmailClaimAction(): Promise<ActionResult> {
	return runServerAction(
		"confirmEmailClaim",
		Effect.gen(function* () {
			const email = yield* requireSignedInEmail;

			const owner = yield* findPendingEmailOwner(email);
			if (!owner) {
				return yield* reject(
					"This email change has expired. Request it again from settings.",
				);
			}
			yield* Effect.annotateCurrentSpan("enduser.id", owner.id);

			const [taken] = yield* findUserIdByEmail(email);
			if (taken) {
				return yield* reject("That email is already used by another account");
			}

			yield* query("applyPendingEmail", () =>
				db
					.update(user)
					.set({
						email,
						emailVerified: true,
						pendingEmail: null,
						pendingEmailExpiresAt: null,
						updatedAt: new Date(),
					})
					.where(eq(user.id, owner.id)),
			);

			yield* logEvent("Email change confirmed", { "enduser.id": owner.id });
			yield* revalidateHome;
		}),
	);
}

export async function declineEmailClaimAction(): Promise<ActionResult> {
	return runServerAction(
		"declineEmailClaim",
		Effect.gen(function* () {
			const email = yield* requireSignedInEmail;

			yield* query("clearPendingEmailByAddress", () =>
				db
					.update(user)
					.set({ pendingEmail: null, pendingEmailExpiresAt: null })
					.where(sql`lower(${user.pendingEmail}) = ${email}`),
			);

			yield* logEvent("Email change declined");
			yield* revalidateHome;
		}),
	);
}
