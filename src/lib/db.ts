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
