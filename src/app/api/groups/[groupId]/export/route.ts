import { Effect } from "effect";
import { getExistingSignedInUser } from "@/lib/current-user";
import { groupExportFilename, groupTransactionsCsv, loadGroupExport } from "@/lib/group-export";
import { runEffect } from "@/lib/telemetry";

const ROUTE = "/api/groups/[groupId]/export";
const privateHeaders = { "Cache-Control": "private, no-store" };

const textResponse = (body: string, status: number) =>
	new Response(body, { status, headers: privateHeaders });

const exportGroup = (groupId: string) =>
	Effect.gen(function* () {
		yield* Effect.annotateCurrentSpan("split.group.id", groupId);

		const currentUser = yield* getExistingSignedInUser();
		if (!currentUser) {
			yield* Effect.annotateCurrentSpan("http.response.status_code", 401);
			return textResponse("Not signed in", 401);
		}

		// Membership is enforced by the GroupLedger DO: non-members get null.
		const result = yield* loadGroupExport(groupId, currentUser.id);
		if (!result) {
			yield* Effect.annotateCurrentSpan("http.response.status_code", 404);
			return textResponse("Group not found", 404);
		}
		const { groupName, rows } = result;

		const transactions = new Set(rows.flatMap((row) => (row.id === null ? [] : [row.id])));
		yield* Effect.annotateCurrentSpan({
			"http.response.status_code": 200,
			"split.export.transaction_count": transactions.size,
		});
		yield* Effect.logInfo("Group transactions exported").pipe(
			Effect.annotateLogs({
				"enduser.id": currentUser.id,
				"split.group.id": groupId,
				"split.export.transaction_count": transactions.size,
			}),
		);

		return new Response(groupTransactionsCsv(rows), {
			headers: {
				...privateHeaders,
				"Content-Type": "text/csv; charset=utf-8",
				"Content-Disposition": `attachment; filename="${groupExportFilename(groupName)}"`,
				"X-Content-Type-Options": "nosniff",
			},
		});
	}).pipe(
		Effect.tapCause((cause) => Effect.logError("Group CSV export failed", cause)),
		Effect.withSpan(`GET ${ROUTE}`, {
			kind: "server",
			attributes: { "http.request.method": "GET", "http.route": ROUTE },
		}),
	);

export async function GET(_request: Request, { params }: { params: Promise<{ groupId: string }> }) {
	const { groupId } = await params;
	try {
		return await runEffect(exportGroup(groupId));
	} catch {
		// Already logged and recorded on the span.
		return textResponse("Unable to export group transactions", 500);
	}
}
