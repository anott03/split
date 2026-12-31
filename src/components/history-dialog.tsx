"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { History, Redo2, Undo2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import type { HistoryActionType } from "@/do/types";
import { formatRelativeDate } from "@/lib/format";
import {
	formatHistoryDateChange,
	type HydratedHistoryEntry,
} from "@/lib/history";
import { runAction } from "@/lib/run-action";
import type { ActionResult } from "@/lib/server-action";
import { cn } from "@/lib/utils";

export type HistoryDialogProps = {
	groupName: string;
	entries: HydratedHistoryEntry[];
	hasMore: boolean;
	onUndo: (
		historyEntryId: string,
	) => Promise<
		ActionResult<{
			historyEntryId: string;
			undoneActionType: HistoryActionType;
		}>
	>;
	onLoadMore?: (
		beforeSeq: number,
	) => Promise<
		ActionResult<{ entries: HydratedHistoryEntry[]; hasMore: boolean }>
	>;
};

type PageState = {
	entriesSource: HydratedHistoryEntry[];
	hasMoreSource: boolean;
	older: HydratedHistoryEntry[];
	hasMore: boolean;
};

function mergeEntries(
	base: HydratedHistoryEntry[],
	older: HydratedHistoryEntry[],
): HydratedHistoryEntry[] {
	const seen = new Set<number>();
	const merged: HydratedHistoryEntry[] = [];
	for (const entry of [...base, ...older]) {
		if (seen.has(entry.seq)) continue;
		seen.add(entry.seq);
		merged.push(entry);
	}
	return merged;
}

export function HistoryDialog({
	groupName,
	entries,
	hasMore,
	onUndo,
	onLoadMore,
}: HistoryDialogProps) {
	const router = useRouter();
	const [pendingId, setPendingId] = useState<string | null>(null);
	const [loadingMore, setLoadingMore] = useState(false);
	const [pageState, setPageState] = useState<PageState>({
		entriesSource: entries,
		hasMoreSource: hasMore,
		older: [],
		hasMore,
	});

	// Reset pagination whenever the server-provided page changes (e.g. after
	// router.refresh()).
	if (
		pageState.entriesSource !== entries ||
		pageState.hasMoreSource !== hasMore
	) {
		setPageState({
			entriesSource: entries,
			hasMoreSource: hasMore,
			older: [],
			hasMore,
		});
	}

	const visibleEntries = mergeEntries(entries, pageState.older);
	const canLoadMore = pageState.hasMore && onLoadMore !== undefined;

	async function handleUndo(entry: HydratedHistoryEntry) {
		setPendingId(entry.id);
		const result = await runAction(() => onUndo(entry.id));
		setPendingId(null);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		toast.success(
			entry.nextAction === "redo" ? "Action redone" : "Action undone",
		);
		router.refresh();
	}

	async function handleLoadMore() {
		if (!onLoadMore || visibleEntries.length === 0) return;
		const lastEntry = visibleEntries[visibleEntries.length - 1];
		if (!lastEntry) return;
		setLoadingMore(true);
		const result = await runAction(() => onLoadMore(lastEntry.seq));
		setLoadingMore(false);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		const data = result.data;
		if (!data) return;
		setPageState((prev) => ({
			...prev,
			older: mergeEntries(prev.older, data.entries),
			hasMore: data.hasMore,
		}));
	}

	return (
		<Dialog>
			<DialogTrigger
				render={
					<Button variant="outline" size="sm">
						<History />
						history
						{entries.length > 0 ? (
							<span className="text-muted-foreground tabular-nums">
								({entries.length}
								{hasMore ? "+" : ""})
							</span>
						) : null}
					</Button>
				}
			/>
			<DialogContent className="min-w-0 gap-4 font-mono sm:max-w-lg">
				<DialogHeader className="pr-8">
					<DialogTitle className="font-mono lowercase">
						activity history
					</DialogTitle>
					<DialogDescription className="text-xs">
						recent changes in {groupName} — up to 200 actions are kept. any
						member can undo a change.
					</DialogDescription>
				</DialogHeader>

				{visibleEntries.length === 0 ? (
					<p className="text-sm text-muted-foreground font-mono">
						no recorded activity yet.
					</p>
				) : (
					<ul className="max-h-[60vh] divide-y overflow-y-auto rounded-md border">
						{visibleEntries.map((entry) => {
							const createdAt = new Date(entry.createdAtMs);
							const isReverted = entry.revertedBySeq !== null;
							const entryKindBadge =
								entry.entryKind === "action" ? null : entry.entryKind;
							const isPending = pendingId === entry.id;
							const isRedoAction = entry.nextAction === "redo";
							const detailLine = [
								entry.dateChange
									? formatHistoryDateChange(entry.dateChange)
									: null,
								entry.detail,
							]
								.filter(Boolean)
								.join(" · ");
							return (
								<li
									key={entry.id}
									className="flex items-start justify-between gap-3 px-3 py-2.5"
								>
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
											<span className="text-sm font-semibold text-foreground">
												{entry.actorName}
											</span>
											<span title={createdAt.toLocaleString()}>
												{formatRelativeDate(createdAt)}
											</span>
											{entryKindBadge !== null ? (
												<span className="rounded-sm bg-muted px-1.5 py-0.5 text-[0.65rem] text-muted-foreground">
													{entryKindBadge}
												</span>
											) : null}
											{isReverted ? (
												<span className="rounded-sm bg-muted px-1.5 py-0.5 text-[0.65rem] text-muted-foreground">
													undone
												</span>
											) : null}
										</div>
										<p
											className={cn(
												"mt-0.5 text-sm wrap-anywhere",
												isReverted &&
													"text-muted-foreground line-through",
											)}
										>
											{entry.label}
										</p>
										{detailLine ? (
											<p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">
												{detailLine}
											</p>
										) : null}
									</div>
									{entry.canUndo ? (
										<Button
											variant="outline"
											size="xs"
											onClick={() => handleUndo(entry)}
											disabled={pendingId !== null}
											aria-label={
												isRedoAction
													? `redo ${entry.label}`
													: `undo ${entry.label}`
											}
										>
											{isRedoAction ? <Redo2 /> : <Undo2 />}
											{isPending
												? isRedoAction
													? "redoing..."
													: "undoing..."
												: isRedoAction
													? "redo"
													: "undo"}
										</Button>
									) : null}
								</li>
							);
						})}
					</ul>
				)}

				{canLoadMore ? (
					<div className="flex justify-center border-t pt-3">
						<Button
							variant="outline"
							size="sm"
							onClick={handleLoadMore}
							disabled={loadingMore || pendingId !== null}
						>
							{loadingMore ? "loading..." : "load older"}
						</Button>
					</div>
				) : null}
			</DialogContent>
		</Dialog>
	);
}
