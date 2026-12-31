import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { Data, Effect } from "effect";
import * as schema from "@/lib/schema";

type Database = DrizzleD1Database<typeof schema>;

let cached: Database | undefined;

function getDb(): Database {
	if (cached) return cached;
	const { env } = getCloudflareContext();
	cached = drizzle(env.DB, { schema });
	return cached;
}

export const db = new Proxy({} as Database, {
	get(_target, prop, receiver) {
		const target = getDb();
		const value = Reflect.get(target, prop, receiver);
		return typeof value === "function" ? value.bind(target) : value;
	},
});

/**
 * D1 enforces SQLite's 100 bound-variable limit per statement. Chunk `IN`
 * clause arguments below that limit (with headroom for other bound params).
 */
export const D1_IN_CLAUSE_CHUNK_SIZE = 80;

export function chunkArray<T>(
	items: readonly T[],
	size: number = D1_IN_CLAUSE_CHUNK_SIZE,
): T[][] {
	if (size <= 0) throw new RangeError("chunk size must be positive");
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		chunks.push(items.slice(i, i + size));
	}
	return chunks;
}

export class DatabaseError extends Data.TaggedError("DatabaseError")<{
	readonly operation: string;
	readonly cause: unknown;
}> {}

/**
 * Runs a D1 query as an Effect inside a client span named after `operation`
 * (e.g. `D1 insertExpense`).
 */
export const query = <A>(operation: string, run: () => Promise<A>) =>
	Effect.tryPromise({
		try: run,
		catch: (cause) => new DatabaseError({ operation, cause }),
	}).pipe(
		Effect.withSpan(`D1 ${operation}`, {
			kind: "client",
			attributes: {
				"db.system.name": "sqlite",
				"db.namespace": "DB",
				"db.operation.name": operation,
			},
		}),
	);
