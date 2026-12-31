"use client";

import { toast } from "sonner";
import { undoGroupAction } from "@/lib/history-actions";
import { runAction } from "@/lib/run-action";

export function showUndoToast(options: {
	message: string;
	groupId: string;
	historyEntryId?: string | null;
	onUndone: () => void;
}) {
	const { message, groupId, historyEntryId, onUndone } = options;
	if (!historyEntryId) {
		toast.success(message);
		return;
	}
	toast.success(message, {
		action: {
			label: "Undo",
			onClick: async () => {
				const res = await runAction(() =>
					undoGroupAction({ groupId, historyEntryId }),
				);
				if (!res.ok) {
					toast.error(res.error);
					return;
				}
				toast.success("Action undone");
				onUndone();
			},
		},
	});
}
