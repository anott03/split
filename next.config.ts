import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

export default function config(phase: string): NextConfig {
	if (phase === PHASE_DEVELOPMENT_SERVER) {
		// Keep next dev on local bindings even though wrangler.jsonc declares
		// remote D1 bindings. Builds do not need a Wrangler proxy at all.
		void initOpenNextCloudflareForDev({ remoteBindings: false });
		const host = process.env.SPLIT_DEV_HOST;
		if (host) return { allowedDevOrigins: [host] };
	}
	return {};
}
