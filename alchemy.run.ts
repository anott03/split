import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Stack } from "alchemy/Stack";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

const WORKER_NAME = "split";
const DOMAIN = "split.twdl.us";
const DEV_PORT = 3000;

const compatibility = {
	date: "2026-06-01",
	flags: ["nodejs_compat", "global_fetch_strictly_public"],
};

const observability = {
	logs: { enabled: true, invocationLogs: true },
};

const prodResources = {
	databaseId: "434303a2-499a-4fcd-ab9b-9e8f5047b019",
	flagshipAppId: "f813a4f2-0dc1-43a0-8b7e-b675e116ecc2",
};

const previewResources = {
	databaseId: "8915adb9-f25c-4fa2-b2be-e9e3cc3af2c7",
	flagshipAppId: "9d30902d-9bb8-4983-8ef7-1bf0259019a3",
};

const bindings = (resources: {
	databaseId: string;
	flagshipAppId: string;
}) => ({
	DB: Cloudflare.D1.Database.lookup({ databaseId: resources.databaseId }),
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

export const Website = Cloudflare.Website.Nextjs(
	"Website",
	Stack.useSync(({ stage }) => {
		if (stage === "prod") {
			return {
				name: WORKER_NAME,
				env: bindings(prodResources),
				compatibility,
				observability,
				domain: { name: DOMAIN, zoneName: "twdl.us" },
				workersDev: { enabled: false, previewsEnabled: true },
			};
		}
		if (stage === "preview") {
			return {
				env: bindings(previewResources),
				compatibility,
				observability,
				preview: { of: WORKER_NAME },
			};
		}
		if (stage.startsWith("dev_")) {
			return {
				env: bindings(previewResources),
				compatibility,
				dev: { mode: "hmr" as const, port: DEV_PORT },
			};
		}
		throw new Error(
			`Unknown stage "${stage}". Use --stage prod, --stage preview, --stage access, or alchemy dev.`,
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
		const site = yield* Website;
		return { url: site.url };
	}),
);
