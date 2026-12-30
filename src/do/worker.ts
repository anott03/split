export { GroupLedger } from "./group-ledger";
export type { GroupDoEnv } from "./group-ledger";

export default {
	fetch() {
		return new Response("Split GroupLedger DO worker", { status: 200 });
	},
};
