import { cache } from "react";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, gt, isNull, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import { isSignUpEnabled } from "@/lib/flags";
import { user, userData } from "@/lib/schema";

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

async function resolveAccessEmail(): Promise<string | undefined> {
	const requestHeaders = await headers();

	if (process.env.NODE_ENV === "development") {
		const devEmail = process.env.SPLIT_DEV_EMAIL;
		if (devEmail) return devEmail;
	}

	const token = requestHeaders.get("cf-access-jwt-assertion");
	if (!token) return undefined;

	const { env } = await getCloudflareContext({ async: true });
	try {
		const { payload } = await jwtVerify(token, getJwks(env.ACCESS_TEAM_DOMAIN), {
			issuer: env.ACCESS_TEAM_DOMAIN,
			audience: env.ACCESS_AUD,
		});
		return Option.getOrUndefined(decodeAccessClaims(payload))?.email;
	} catch (cause) {
		console.error("Cloudflare Access JWT verification failed", cause);
		return undefined;
	}
}

export async function resolveSignedInEmail(): Promise<string | undefined> {
	const rawEmail = await resolveAccessEmail();
	return rawEmail?.trim().toLowerCase();
}

async function findUserByEmail(email: string): Promise<CurrentUser | undefined> {
	const [row] = await db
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
		.limit(1);
	if (!row) return undefined;

	const pendingIsActive =
		row.pendingEmailExpiresAt !== null &&
		row.pendingEmailExpiresAt.getTime() > Date.now();
	return {
		id: row.id,
		name: row.name,
		email: row.email,
		pendingEmail: pendingIsActive ? row.pendingEmail : null,
	};
}

// Read-only lookup for GET endpoints that must not provision accounts.
export async function getExistingSignedInUser(): Promise<CurrentUser | undefined> {
	const email = await resolveSignedInEmail();
	return email ? findUserByEmail(email) : undefined;
}

export async function findPendingEmailOwner(
	email: string,
): Promise<PendingEmailOwner | undefined> {
	const [row] = await db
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
		.limit(1);
	return row;
}

async function createUser(email: string): Promise<CurrentUser> {
	const id = crypto.randomUUID();
	const name = email.split("@")[0] || email;
	const now = new Date();

	await db
		.insert(user)
		.values({
			id,
			name,
			email,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing({ target: user.email });

	const created = await findUserByEmail(email);
	if (!created) throw new Error(`Failed to create user for ${email}`);

	await db
		.insert(userData)
		.values({ userId: created.id })
		.onConflictDoNothing();

	return created;
}

export const getCurrentUser = cache(async (): Promise<CurrentUserResult> => {
	const email = await resolveSignedInEmail();
	if (!email) return { status: "unauthenticated" };

	const existing = await findUserByEmail(email);
	if (existing) return { status: "authenticated", user: existing, isNew: false };

	const owner = await findPendingEmailOwner(email);
	if (owner) return { status: "pending-email-claim", email, owner };

	if (!(await isSignUpEnabled(email))) {
		return { status: "sign-up-disabled", email };
	}

	return { status: "authenticated", user: await createUser(email), isNew: true };
});

export async function requireCurrentUser(): Promise<CurrentUser> {
	const result = await getCurrentUser();
	if (result.status !== "authenticated") throw new Error("Not authenticated");
	return result.user;
}
