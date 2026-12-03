import type { WebsiteEnv } from "./alchemy.run.ts";

declare global {
	interface CloudflareEnv extends WebsiteEnv {}
}

export {};
