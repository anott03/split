import { getExistingSignedInUser } from "@/lib/current-user";
import { groupExportFilename, groupTransactionsCsv, loadGroupExport } from "@/lib/group-export";

const privateHeaders = { "Cache-Control": "private, no-store" };

export async function GET(_request: Request, { params }: { params: Promise<{ groupId: string }> }) {
	try {
		const currentUser = await getExistingSignedInUser();
		if (!currentUser) {
			return new Response("Not signed in", { status: 401, headers: privateHeaders });
		}

		const { groupId } = await params;
		const rows = await loadGroupExport(groupId, currentUser.id);
		const first = rows[0];
		if (!first) {
			return new Response("Group not found", { status: 404, headers: privateHeaders });
		}

		return new Response(groupTransactionsCsv(rows), {
			headers: {
				...privateHeaders,
				"Content-Type": "text/csv; charset=utf-8",
				"Content-Disposition": `attachment; filename="${groupExportFilename(first.groupName)}"`,
				"X-Content-Type-Options": "nosniff",
			},
		});
	} catch (error) {
		console.error("Group CSV export failed", error);
		return new Response("Unable to export group transactions", { status: 500, headers: privateHeaders });
	}
}
