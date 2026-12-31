import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { GroupLedger } from "./src/do/worker";

const WORKER_NAME = "split";
const PREVIEW_GROUP_DO_WORKER_NAME = `${WORKER_NAME}-group-do-preview`;
const MCP_WORKER_NAME = "split-mcp-preview";
const DOMAIN = "split.twdl.us";
const DEV_PORT = 3000;
const MCP_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

const compatibility = {
	// >= 2026-07-28 for `ctx.tracing` (Effect spans mirrored into Workers Traces).
	date: "2026-08-25",
	flags: ["nodejs_compat", "global_fetch_strictly_public"],
};

const prodResources = {
	databaseId: "434303a2-499a-4fcd-ab9b-9e8f5047b019",
	flagshipAppId: "f813a4f2-0dc1-43a0-8b7e-b675e116ecc2",
};

const previewResources = {
	databaseId: "8915adb9-f25c-4fa2-b2be-e9e3cc3af2c7",
	flagshipAppId: "9d30902d-9bb8-4983-8ef7-1bf0259019a3",
};

// Local-only D1 database for `dev_*` stages. Prod/preview databases are
// always looked up (never managed) so Alchemy can't touch production data.
const LocalDB = Cloudflare.D1.Database("LocalDB", {
	migrations: "./drizzle",
});

/**
 * Parses `OTEL_EXPORTER_OTLP_HEADERS` (`key1=value1,key2=value2`, values
 * URL-encoded, per the OpenTelemetry exporter spec). Values stay redacted.
 */
const parseOtlpHeaders = (raw: string) => {
	const headers: Record<string, Redacted.Redacted<string>> = {};
	for (const pair of raw.split(",")) {
		const separator = pair.indexOf("=");
		if (separator <= 0) continue;
		const key = pair.slice(0, separator).trim();
		const value = pair.slice(separator + 1).trim();
		if (!key) continue;
		let decoded = value;
		try {
			decoded = decodeURIComponent(value);
		} catch {}
		headers[key] = Redacted.make(decoded);
	}
	return headers;
};

const signalUrl = (endpoint: string, signal: "traces" | "logs") => {
	const url = new URL(endpoint);
	url.pathname = url.pathname.replace(/\/?$/, `/v1/${signal}`);
	return url.toString();
};

/**
 * Optional OTLP export. When `OTEL_EXPORTER_OTLP_ENDPOINT` is set in `.env` /
 * the process environment at deploy time, Cloudflare pushes the Worker's
 * traces and logs to it through Workers Observability destinations. Without
 * it, traces and logs stay in the Cloudflare dashboard only.
 */
const OtelDestinations = Effect.gen(function* () {
	const nonEmpty = <A>(config: Config.Config<A>, isEmpty: (value: A) => boolean) =>
		Config.option(config).pipe(Config.map(Option.filter((value) => !isEmpty(value))));
	const endpoint = yield* nonEmpty(
		Config.String("OTEL_EXPORTER_OTLP_ENDPOINT"),
		(value) => value.trim() === "",
	);
	if (Option.isNone(endpoint)) return undefined;
	const rawHeaders = yield* nonEmpty(
		Config.Redacted("OTEL_EXPORTER_OTLP_HEADERS"),
		(value) => Redacted.value(value).trim() === "",
	);
	const headers = Option.match(rawHeaders, {
		onNone: () => ({}),
		onSome: (value) => parseOtlpHeaders(Redacted.value(value)),
	});

	const traces = yield* Cloudflare.Workers.ObservabilityDestination("OtelTraces", {
		url: signalUrl(endpoint.value, "traces"),
		headers,
		logpushDataset: "opentelemetry-traces",
	});
	const logs = yield* Cloudflare.Workers.ObservabilityDestination("OtelLogs", {
		url: signalUrl(endpoint.value, "logs"),
		headers,
		logpushDataset: "opentelemetry-logs",
	});
	return { traces: traces.slug, logs: logs.slug };
}).pipe(Effect.orDie);

/**
 * Workers Logs + Traces, exported to the OTLP destinations when configured.
 */
const Observability = OtelDestinations.pipe(
	Effect.map((destinations) => ({
		enabled: true,
		logs: {
			enabled: true,
			invocationLogs: true,
			...(destinations && { destinations: [destinations.logs] }),
		},
		traces: {
			enabled: true,
			...(destinations && { destinations: [destinations.traces] }),
		},
	})),
);

const bindings = (
	resources: {
		databaseId: string;
		flagshipAppId: string;
	},
	dbOverride?: ReturnType<typeof Cloudflare.D1.Database.lookup>,
) => ({
	DB:
		dbOverride ??
		Cloudflare.D1.Database.lookup({ databaseId: resources.databaseId }),
	FLAGS: Cloudflare.Flagship.App.lookup({ appId: resources.flagshipAppId }),
	IMAGES: Cloudflare.Images.Images("IMAGES"),
	ACCESS_TEAM_DOMAIN: Config.String("ACCESS_TEAM_DOMAIN"),
	ACCESS_AUD: Cloudflare.Access.Application.lookup({ name: WORKER_NAME }).aud,
});

const AccessApplication = Effect.gen(function* () {
	const oneTimePin = Cloudflare.Access.IdentityProvider.lookup({
		type: "onetimepin",
	});
	const worker = Cloudflare.Worker.lookup({ name: WORKER_NAME });

	return yield* Cloudflare.Access.Application("Access", {
		type: "self_hosted",
		name: WORKER_NAME,
		destinations: [
			{ type: "worker", workerId: worker.workerId },
			{ type: "preview_worker", workerId: worker.workerId },
		],
		policies: [{ decision: "allow", include: ["everyone"] }],
		allowedIdps: [oneTimePin.identityProviderId],
		autoRedirectToIdentity: true,
		sessionDuration: "720h",
	});
});

const PUBLIC_ASSET_PATHS = [
	"manifest.webmanifest",
	"sw.js",
	"favicon.svg",
	"apple-touch-icon.png",
	"icons/*",
];

const PublicAssetsApplication = Cloudflare.Access.Application("PublicAssets", {
	type: "self_hosted",
	name: `${WORKER_NAME}-public-assets`,
	destinations: PUBLIC_ASSET_PATHS.map((path) => ({
		type: "public" as const,
		uri: `${DOMAIN}/${path}`,
	})),
	policies: [{ decision: "bypass", include: ["everyone"] }],
});

const McpWorker = Cloudflare.Worker(
	"McpWorker",
	Effect.gen(function* () {
		const { stage } = yield* Stack;
		if (stage !== "mcp-preview") {
			return yield* Effect.die(
				new Error(
					`The MCP Worker is only available in the mcp-preview stage (got "${stage}").`,
				),
			);
		}

		const userId = yield* Config.String("SPLIT_MCP_USER_ID");
		if (!userId || userId !== userId.trim()) {
			return yield* Effect.die(
				new Error(
					"SPLIT_MCP_USER_ID must be non-empty and have no surrounding whitespace.",
				),
			);
		}

		const token = yield* Config.Redacted("SPLIT_MCP_TOKEN");
		if (!MCP_TOKEN_PATTERN.test(Redacted.value(token))) {
			return yield* Effect.die(
				new Error(
					"SPLIT_MCP_TOKEN must be 64 lowercase hex characters for the mcp-preview stage (generate with `openssl rand -hex 32`).",
				),
			);
		}

		return {
			name: MCP_WORKER_NAME,
			main: "./src/mcp/worker.ts",
			env: {
				DB: Cloudflare.D1.Database.lookup({
					databaseId: previewResources.databaseId,
				}),
				GROUP_LEDGER: Cloudflare.DurableObject<GroupLedger>("GroupLedger", {
					scriptName: PREVIEW_GROUP_DO_WORKER_NAME,
				}),
				SPLIT_MCP_USER_ID: userId,
				SPLIT_MCP_TOKEN: token,
			},
			compatibility,
			observability: {
				enabled: true,
				logs: { enabled: true, invocationLogs: true },
				traces: { enabled: true },
			},
			workersDev: { enabled: true, previewsEnabled: false },
		};
	}),
);

export type McpEnv = Cloudflare.InferEnv<typeof McpWorker>;

export const GroupDoWorker = Cloudflare.Worker(
	"GroupDoWorker",
	Effect.gen(function* () {
		const { stage } = yield* Stack;
		if (stage === "prod") {
			return {
				name: `${WORKER_NAME}-group-do`,
				main: "./src/do/worker.ts",
				compatibility,
				observability: yield* Observability,
				workersDev: { enabled: false, previewsEnabled: false },
				env: {
					DB: Cloudflare.D1.Database.lookup({
						databaseId: prodResources.databaseId,
					}),
					GROUP_LEDGER: Cloudflare.DurableObject<GroupLedger>("GroupLedger"),
				},
			};
		}
		if (stage === "preview") {
			return {
				name: PREVIEW_GROUP_DO_WORKER_NAME,
				main: "./src/do/worker.ts",
				compatibility,
				observability: yield* Observability,
				workersDev: { enabled: false, previewsEnabled: false },
				env: {
					DB: Cloudflare.D1.Database.lookup({
						databaseId: previewResources.databaseId,
					}),
					GROUP_LEDGER: Cloudflare.DurableObject<GroupLedger>("GroupLedger"),
				},
			};
		}
		if (stage.startsWith("dev_")) {
			const localDb = yield* LocalDB;
			return {
				main: "./src/do/worker.ts",
				compatibility,
				env: {
					DB: localDb,
					GROUP_LEDGER: Cloudflare.DurableObject<GroupLedger>("GroupLedger"),
				},
			};
		}
		return yield* Effect.die(
			new Error(
				`Unknown stage "${stage}". Use --stage prod, --stage preview, --stage access, --stage mcp-preview, or alchemy dev.`,
			),
		);
	}),
);

export type GroupDoWorkerEnv = Cloudflare.InferEnv<typeof GroupDoWorker>;

export const Website = Cloudflare.Website.Nextjs(
	"Website",
	Effect.gen(function* () {
		const { stage } = yield* Stack;
		const groupDo = yield* GroupDoWorker;
		const groupLedger = Cloudflare.DurableObject<GroupLedger>("GroupLedger", {
			scriptName: groupDo.workerName,
		});
		if (stage === "prod") {
			return {
				name: WORKER_NAME,
				env: { ...bindings(prodResources), GROUP_LEDGER: groupLedger },
				compatibility,
				observability: yield* Observability,
				domain: { name: DOMAIN, zoneName: "twdl.us" },
				workersDev: { enabled: false, previewsEnabled: true },
			};
		}
		if (stage === "preview") {
			return {
				env: { ...bindings(previewResources), GROUP_LEDGER: groupLedger },
				compatibility,
				observability: yield* Observability,
				preview: { of: WORKER_NAME },
			};
		}
		if (stage.startsWith("dev_")) {
			const localDb = yield* LocalDB;
			return {
				env: {
					...bindings(previewResources, localDb),
					GROUP_LEDGER: groupLedger,
				},
				compatibility,
				dev: { mode: "hmr" as const, port: DEV_PORT },
			};
		}
		return yield* Effect.die(
			new Error(
				`Unknown stage "${stage}". Use --stage prod, --stage preview, --stage access, --stage mcp-preview, or alchemy dev.`,
			),
		);
	}),
);

export type WebsiteEnv = Cloudflare.InferEnv<typeof Website>;

export default Alchemy.Stack(
	"split",
	{
		providers: Cloudflare.providers(),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		const { stage } = yield* Stack;
		if (stage === "access") {
			const app = yield* AccessApplication;
			yield* PublicAssetsApplication;
			return { url: app.domain };
		}
		if (stage === "mcp-preview") {
			const mcp = yield* McpWorker;
			const url = mcp.url.pipe(
				Output.map((value) =>
					value === undefined ? value : new URL("/mcp", value).toString(),
				),
			);
			return { url };
		}
		const site = yield* Website;
		return { url: site.url };
	}),
);
