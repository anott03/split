import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { getCloudflareContext } from "@opennextjs/cloudflare";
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
