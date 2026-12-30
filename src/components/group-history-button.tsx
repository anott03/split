"use client";

import { HistoryDialog } from "@/components/history-dialog";
import { listGroupHistoryAction, undoGroupAction } from "@/lib/history-actions";
import type { HydratedHistoryEntry } from "@/lib/history";

type Props = {
	groupId: string;
	groupName: string;
	entries: HydratedHistoryEntry[];
	hasMore: boolean;
	placeholderNames?: Record<string, string>;
};

export function GroupHistoryButton({
	groupId,
	groupName,
	entries,
	hasMore,
	placeholderNames,
}: Props) {
	return (
		<HistoryDialog
			groupName={groupName}
			entries={entries}
			hasMore={hasMore}
			onUndo={(historyEntryId) =>
				undoGroupAction({ groupId, historyEntryId })
			}
			onLoadMore={(beforeSeq) =>
				listGroupHistoryAction({ groupId, beforeSeq, placeholderNames })
			}
		/>
	);
}
