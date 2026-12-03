import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, gt, isNull, sql } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { headers } from "next/headers";
import { db, query } from "@/lib/db";
import { isSignUpEnabled } from "@/lib/flags";
import { user, userData } from "@/lib/schema";
import { logEvent } from "@/lib/telemetry";

export type CurrentUser = {
	id: string;
	name: string;
	email: string;
	pendingEmail: string | null;
};

export type PendingEmailOwner = {
	id: string;
	name: string;
	email: string;
};

export type CurrentUserResult =
	| { status: "authenticated"; user: CurrentUser; isNew: boolean }
	| { status: "unauthenticated" }
	| { status: "sign-up-disabled"; email: string }
	| { status: "pending-email-claim"; email: string; owner: PendingEmailOwner };

export const PENDING_EMAIL_TTL_MS = 60 * 60 * 1000;

export class NotAuthenticated extends Data.TaggedError("NotAuthenticated")<{}> {}

const accessClaims = Schema.Struct({ email: Schema.String });
const decodeAccessClaims = Schema.decodeUnknownOption(accessClaims);

const jwksByTeamDomain = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getJwks(teamDomain: string) {
	let jwks = jwksByTeamDomain.get(teamDomain);
	if (!jwks) {
		jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", teamDomain));
		jwksByTeamDomain.set(teamDomain, jwks);
	}
	return jwks;
}

const verifyAccessJwt = Effect.fn("auth.verifyAccessJwt")(function* (
	token: string,
) {
	const { env } = yield* Effect.promise(() =>
		getCloudflareContext({ async: true }),
	);
	return yield* Effect.tryPromise({
		try: () =>
			jwtVerify(token, getJwks(env.ACCESS_TEAM_DOMAIN), {
				issuer: env.ACCESS_TEAM_DOMAIN,
				audience: env.ACCESS_AUD,
			}),
		catch: (cause) => cause,
	}).pipe(
		Effect.map(({ payload }) =>
			Option.getOrUndefined(decodeAccessClaims(payload))?.email,
		),
		Effect.catch((cause) =>
			Effect.logWarning("Cloudflare Access JWT verification failed").pipe(
				Effect.annotateLogs({ "exception.message": String(cause) }),
				Effect.as(undefined),
			),
		),
	);
});

const resolveAccessEmail = Effect.gen(function* () {
	// Effect.promise keeps Next's dynamic-rendering signals as defects so they
	// propagate unchanged.
	const requestHeaders = yield* Effect.promise(() => headers());

	if (process.env.NODE_ENV === "development") {
		const devEmail = process.env.SPLIT_DEV_EMAIL;
		if (devEmail) return devEmail;
	}

	const token = requestHeaders.get("cf-access-jwt-assertion");
	if (!token) return undefined;
	return yield* verifyAccessJwt(token);
});

export const resolveSignedInEmail = resolveAccessEmail.pipe(
	Effect.map((rawEmail) => rawEmail?.trim().toLowerCase()),
);

const findUserByEmail = Effect.fn("auth.findUserByEmail")(function* (
	email: string,
) {
	const [row] = yield* query("findUserByEmail", () =>
		db
			.select({
				id: user.id,
				name: user.name,
				email: user.email,
				pendingEmail: user.pendingEmail,
				pendingEmailExpiresAt: user.pendingEmailExpiresAt,
			})
			.from(user)
			.where(sql`lower(${user.email}) = ${email}`)
			.orderBy(user.createdAt)
			.limit(1),
	);
	if (!row) return undefined;

	const pendingIsActive =
		row.pendingEmailExpiresAt !== null &&
		row.pendingEmailExpiresAt.getTime() > Date.now();
	const found: CurrentUser = {
		id: row.id,
		name: row.name,
		email: row.email,
		pendingEmail: pendingIsActive ? row.pendingEmail : null,
	};
	return found;
});

/**
 * The signed-in user's existing account, if any. Read-only: never provisions
 * accounts or resolves pending email claims, so it is safe for GET routes.
 */
export const getExistingSignedInUser = Effect.fn("auth.getExistingSignedInUser")(
	function* () {
		const email = yield* resolveSignedInEmail;
		const existing = email ? yield* findUserByEmail(email) : undefined;
		if (existing) {
			yield* Effect.annotateCurrentSpan("enduser.id", existing.id);
		}
		return existing;
	},
);

export const findPendingEmailOwner = Effect.fn("auth.findPendingEmailOwner")(
	function* (email: string) {
		const [row] = yield* query("findPendingEmailOwner", () =>
			db
				.select({ id: user.id, name: user.name, email: user.email })
				.from(user)
				.where(
					and(
						sql`lower(${user.pendingEmail}) = ${email}`,
						gt(user.pendingEmailExpiresAt, new Date()),
						isNull(user.placeholderGroupId),
					),
				)
				.orderBy(user.pendingEmailExpiresAt)
				.limit(1),
		);
		const owner: PendingEmailOwner | undefined = row;
		return owner;
	},
);

const createUser = Effect.fn("auth.createUser")(function* (email: string) {
	const id = crypto.randomUUID();
	const name = email.split("@")[0] || email;
	const now = new Date();

	yield* query("insertUser", () =>
		db
			.insert(user)
			.values({
				id,
				name,
				email,
				emailVerified: true,
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoNothing({ target: user.email }),
	);

	const created = yield* findUserByEmail(email);
	if (!created) {
		return yield* Effect.die(new Error("Failed to create user"));
	}

	yield* query("insertUserData", () =>
		db.insert(userData).values({ userId: created.id }).onConflictDoNothing(),
	);

	yield* Effect.annotateCurrentSpan("enduser.id", created.id);
	yield* logEvent("User signed up", { "enduser.id": created.id });
	return created;
});

const signUpEnabled = (email: string) =>
	Effect.promise(() => isSignUpEnabled(email)).pipe(
		Effect.tap((enabled) =>
			Effect.annotateCurrentSpan("feature_flag.result.value", enabled),
		),
		Effect.withSpan("flags.signUpEnabled", {
			attributes: { "feature_flag.key": "sign-up-enabled" },
		}),
	);

const resolveCurrentUser = Effect.gen(function* () {
	const email = yield* resolveSignedInEmail;
	if (!email) {
		return { status: "unauthenticated" } satisfies CurrentUserResult;
	}

	const existing = yield* findUserByEmail(email);
	if (existing) {
		return {
			status: "authenticated",
			user: existing,
			isNew: false,
		} satisfies CurrentUserResult;
	}

	const owner = yield* findPendingEmailOwner(email);
	if (owner) {
		return {
			status: "pending-email-claim",
			email,
			owner,
		} satisfies CurrentUserResult;
	}

	if (!(yield* signUpEnabled(email))) {
		yield* logEvent("Sign-up blocked by feature flag");
		return { status: "sign-up-disabled", email } satisfies CurrentUserResult;
	}

	return {
		status: "authenticated",
		user: yield* createUser(email),
		isNew: true,
	} satisfies CurrentUserResult;
});

/**
 * Resolves the Cloudflare Access identity to a `user` row, creating one when
 * sign-up is allowed. Annotates the current span with the outcome.
 */
export const getCurrentUser = Effect.fn("auth.getCurrentUser")(function* () {
	const result = yield* resolveCurrentUser;
	yield* Effect.annotateCurrentSpan("split.auth.status", result.status);
	if (result.status === "authenticated") {
		yield* Effect.annotateCurrentSpan("enduser.id", result.user.id);
	}
	return result;
});

/**
 * The signed-in user, or `NotAuthenticated` when there isn't one.
 */
export const requireCurrentUser = Effect.gen(function* () {
	const result = yield* getCurrentUser();
	if (result.status !== "authenticated") {
		return yield* new NotAuthenticated();
	}
	return result.user;
});
