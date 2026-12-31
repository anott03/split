import { timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { user } from "@/lib/schema";
import type { McpEnv } from "../../alchemy.run";

type McpAuthEnv = Pick<McpEnv, "DB" | "SPLIT_MCP_TOKEN" | "SPLIT_MCP_USER_ID">;

// Operator tokens are generated with `openssl rand -hex 32` (32 bytes = 64
// lowercase hex characters).
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

/**
 * Authenticates a preview-only MCP request with a single fixed operator token
 * and resolves the single configured existing non-placeholder Split user.
 *
 * Returns undefined for any authentication or configuration failure. D1 errors
 * are not caught and propagate to the caller.
 */
export async function authenticate(
	request: Request,
	env: McpAuthEnv,
): Promise<string | undefined> {
	const configuredToken = env.SPLIT_MCP_TOKEN;
	if (
		typeof configuredToken !== "string" ||
		!TOKEN_PATTERN.test(configuredToken)
	) {
		return undefined;
	}

	const configuredUserId = env.SPLIT_MCP_USER_ID;
	if (typeof configuredUserId !== "string" || configuredUserId.length === 0) {
		return undefined;
	}

	const authorization = request.headers.get("Authorization");
	if (authorization === null) return undefined;

	const separator = authorization.indexOf(" ");
	if (separator === -1) return undefined;
	const scheme = authorization.slice(0, separator);
	const presentedToken = authorization.slice(separator + 1);
	if (scheme.toLowerCase() !== "bearer") return undefined;
	if (!TOKEN_PATTERN.test(presentedToken)) return undefined;

	if (
		!timingSafeEqual(
			encoder.encode(presentedToken),
			encoder.encode(configuredToken),
		)
	) {
		return undefined;
	}

	const database = drizzle(env.DB);
	const rows = await database
		.select({ id: user.id })
		.from(user)
		.where(
			and(eq(user.id, configuredUserId), isNull(user.placeholderGroupId)),
		)
		.limit(1);

	return rows[0]?.id;
}
