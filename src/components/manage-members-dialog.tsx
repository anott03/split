"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Download, Settings, UserCheck, UserMinus, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/run-action";
import { showUndoToast } from "@/lib/undo-toast";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import {
	addGroupMemberAction,
	addPlaceholderMemberAction,
	assignPlaceholderAction,
	removeGroupMemberAction,
} from "@/lib/groups-actions";
import type { GroupMember, GroupSummary } from "@/lib/groups";
import type { UserSummary } from "@/lib/expenses";

type Props = {
	group: GroupSummary;
	members: GroupMember[];
	allUsers: UserSummary[];
};

function extractHistoryEntryId(data: unknown): string | undefined {
	if (!data || typeof data !== "object" || !("historyEntryId" in data)) {
		return undefined;
	}
	const value = (data as { historyEntryId?: unknown }).historyEntryId;
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function ManageMembersDialog({ group, members, allUsers }: Props) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const [selectedToAdd, setSelectedToAdd] = useState<string>("");
	const [placeholderName, setPlaceholderName] = useState("");
	const [assigningId, setAssigningId] = useState<string | null>(null);
	const [assignTarget, setAssignTarget] = useState<string>("");
	const [pendingId, setPendingId] = useState<string | null>(null);

	const memberIds = new Set(members.map((m) => m.id));
	const candidates = allUsers.filter((u) => !memberIds.has(u.id));
	const realMemberCount = members.filter((m) => !m.isPlaceholder).length;

	async function handleAdd() {
		if (!selectedToAdd) return;
		setPendingId(selectedToAdd);
		const result = await runAction(() =>
			addGroupMemberAction({
				groupId: group.id,
				userId: selectedToAdd,
			}),
		);
		setPendingId(null);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		showUndoToast({
			message: "Member added",
			groupId: group.id,
			historyEntryId: extractHistoryEntryId(result.data),
			onUndone: () => router.refresh(),
		});
		setSelectedToAdd("");
		router.refresh();
	}

	async function handleAddPlaceholder(e: React.FormEvent) {
		e.preventDefault();
		const name = placeholderName.trim();
		if (!name) return;
		setPendingId("placeholder");
		const result = await runAction(() =>
			addPlaceholderMemberAction({ groupId: group.id, name }),
		);
		setPendingId(null);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		showUndoToast({
			message: `${name} added`,
			groupId: group.id,
			historyEntryId: extractHistoryEntryId(result.data),
			onUndone: () => router.refresh(),
		});
		setPlaceholderName("");
		router.refresh();
	}

	async function handleAssign(placeholderUserId: string) {
		if (!assignTarget) return;
		setPendingId(placeholderUserId);
		const result = await runAction(() =>
			assignPlaceholderAction({
				groupId: group.id,
				placeholderUserId,
				userId: assignTarget,
			}),
		);
		setPendingId(null);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		showUndoToast({
			message: "Transactions assigned",
			groupId: group.id,
			historyEntryId: extractHistoryEntryId(result.data),
			onUndone: () => router.refresh(),
		});
		setAssigningId(null);
		setAssignTarget("");
		router.refresh();
	}

	async function handleRemove(userId: string) {
		setPendingId(userId);
		const result = await runAction(() =>
			removeGroupMemberAction({
				groupId: group.id,
				userId,
			}),
		);
		setPendingId(null);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		showUndoToast({
			message: "Member removed",
			groupId: group.id,
			historyEntryId: extractHistoryEntryId(result.data),
			onUndone: () => router.refresh(),
		});
		router.refresh();
	}

	function startAssigning(placeholderUserId: string) {
		setAssigningId((prev) =>
			prev === placeholderUserId ? null : placeholderUserId,
		);
		setAssignTarget("");
	}

	const candidateItems = Object.fromEntries(
		candidates.map((u) => [u.id, u.name]),
	);
	const assignItems = Object.fromEntries(allUsers.map((u) => [u.id, u.name]));

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger
				render={
					<Button variant="outline" size="sm" aria-label="Group settings">
						<Settings />
					</Button>
				}
			/>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{group.name} — settings</DialogTitle>
					<DialogDescription>
						Manage members or export this group’s transactions.
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-2">
					<Label>current members</Label>
					<ul className="flex flex-col gap-1.5">
						{members.map((u) => (
							<li key={u.id} className="flex flex-col gap-1.5 text-sm">
								<div className="flex items-center justify-between gap-2">
									<span className="flex flex-col">
										<span>{u.name}</span>
										<span className="text-xs text-muted-foreground">
											{u.isPlaceholder ? "not on split yet" : u.email}
										</span>
									</span>
									<span className="flex items-center gap-1">
										{u.isPlaceholder ? (
											<Button
												variant="ghost"
												size="icon-sm"
												onClick={() => startAssigning(u.id)}
												disabled={pendingId === u.id}
												aria-label={`assign ${u.name} to a user`}
											>
												<UserCheck />
											</Button>
										) : null}
										<Button
											variant="ghost"
											size="icon-sm"
											onClick={() => handleRemove(u.id)}
											disabled={
												pendingId === u.id ||
												(!u.isPlaceholder && realMemberCount <= 1)
											}
											aria-label={`remove ${u.name}`}
										>
											<UserMinus />
										</Button>
									</span>
								</div>
								{assigningId === u.id ? (
									<div className="flex items-center gap-2">
										<Select
											items={assignItems}
											value={assignTarget}
											onValueChange={(v) => setAssignTarget(v ?? "")}
										>
											<SelectTrigger className="w-full">
												<SelectValue placeholder="Assign to user" />
											</SelectTrigger>
											<SelectContent>
												{allUsers.map((target) => (
													<SelectItem key={target.id} value={target.id}>
														<span className="flex flex-col text-left">
															<span>{target.name}</span>
															<span className="text-xs text-muted-foreground">
																{target.email}
															</span>
														</span>
													</SelectItem>
												))}
											</SelectContent>
										</Select>
										<Button
											type="button"
											size="sm"
											onClick={() => handleAssign(u.id)}
											disabled={!assignTarget || pendingId === u.id}
										>
											assign
										</Button>
									</div>
								) : null}
							</li>
						))}
					</ul>
				</div>

				<Separator />

				<div className="flex flex-col gap-2">
					<Label>add a member</Label>
					{candidates.length === 0 ? (
						<p className="text-xs text-muted-foreground">
							No other users to add.
						</p>
					) : (
						<div className="flex items-center gap-2">
							<Select
								items={candidateItems}
								value={selectedToAdd}
								onValueChange={(v) => setSelectedToAdd(v ?? "")}
							>
								<SelectTrigger className="w-full">
									<SelectValue placeholder="Choose a user" />
								</SelectTrigger>
								<SelectContent>
									{candidates.map((u) => (
										<SelectItem key={u.id} value={u.id}>
											<span className="flex flex-col text-left">
												<span>{u.name}</span>
												<span className="text-xs text-muted-foreground">
													{u.email}
												</span>
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Button
								type="button"
								size="sm"
								onClick={handleAdd}
								disabled={!selectedToAdd || pendingId === selectedToAdd}
							>
								<UserPlus />
								add
							</Button>
						</div>
					)}
				</div>

				<form onSubmit={handleAddPlaceholder} className="flex flex-col gap-2">
					<Label htmlFor="placeholder-name">
						add someone not on split yet
					</Label>
					<div className="flex items-center gap-2">
						<Input
							id="placeholder-name"
							placeholder="name"
							value={placeholderName}
							onChange={(e) => setPlaceholderName(e.target.value)}
							disabled={pendingId === "placeholder"}
						/>
						<Button
							type="submit"
							size="sm"
							disabled={!placeholderName.trim() || pendingId === "placeholder"}
						>
							<UserPlus />
							add
						</Button>
					</div>
					<p className="text-xs text-muted-foreground">
						Split expenses with them now, then assign them once they join.
					</p>
				</form>

				<DialogFooter>
					<Button
						variant="outline"
						nativeButton={false}
						render={<a href={`/api/groups/${encodeURIComponent(group.id)}/export`} download />}
					>
						<Download aria-hidden="true" />
						Export CSV
					</Button>
					<DialogClose render={<Button variant="outline" />}>
						done
					</DialogClose>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
