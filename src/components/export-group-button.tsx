"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

export function ExportGroupButton({ groupId }: { groupId: string }) {
	const [isPending, setIsPending] = useState(false);
	async function download() {
		setIsPending(true);
		try {
			const response = await fetch("/api/groups/" + encodeURIComponent(groupId) + "/export");
			if (!response.ok || !response.headers.get("Content-Type")?.startsWith("text/csv")) {
				throw new Error("Export failed");
			}
			const url = URL.createObjectURL(await response.blob());
			const link = document.createElement("a");
			link.href = url;
			link.download = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] ?? "group-export.csv";
			document.body.appendChild(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch {
			toast.error("Unable to export group data. Please try again.");
		} finally {
			setIsPending(false);
		}
	}
	return <Button variant="outline" disabled={isPending} onClick={download} aria-busy={isPending}>
		<Download aria-hidden="true" />{isPending ? "Exporting..." : "Export CSV"}
	</Button>;
}
