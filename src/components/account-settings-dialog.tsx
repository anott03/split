"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { UserRoundCog } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import {
	cancelEmailChangeAction,
	requestEmailChangeAction,
	updateNameAction,
} from "@/lib/account-actions";
import { runAction } from "@/lib/run-action";

export type AccountSettings = {
	name: string;
	email: string;
	pendingEmail: string | null;
	defaultOpen: boolean;
};

export function AccountSettingsDialog({
	name,
	email,
	pendingEmail,
	defaultOpen,
}: AccountSettings) {
	const router = useRouter();
	const [open, setOpen] = useState(defaultOpen);
	const [nameInput, setNameInput] = useState(name);
	const [emailInput, setEmailInput] = useState("");
	const [isSavingName, setIsSavingName] = useState(false);
	const [isSavingEmail, setIsSavingEmail] = useState(false);

	function handleOpenChange(next: boolean) {
		setOpen(next);
		if (next) {
			setNameInput(name);
			setEmailInput("");
		}
	}

	async function handleNameSubmit(e: React.FormEvent) {
		e.preventDefault();
		setIsSavingName(true);
		const result = await runAction(() =>
			updateNameAction({ name: nameInput }),
		);
		setIsSavingName(false);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		toast.success("Name updated");
		router.refresh();
	}

	async function handleEmailSubmit(e: React.FormEvent) {
		e.preventDefault();
		setIsSavingEmail(true);
		const result = await runAction(() =>
			requestEmailChangeAction({ email: emailInput }),
		);
		setIsSavingEmail(false);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		setEmailInput("");
		router.refresh();
	}

	async function handleCancelEmailChange() {
		setIsSavingEmail(true);
		const result = await runAction(() => cancelEmailChangeAction());
		setIsSavingEmail(false);
		if (!result.ok) {
			toast.error(result.error);
			return;
		}
		router.refresh();
	}

	const nameUnchanged = nameInput.trim() === name;

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogTrigger
				render={
					<Button variant="outline" size="sm">
						<UserRoundCog />
						account
					</Button>
				}
			/>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>account</DialogTitle>
					<DialogDescription>
						{defaultOpen
							? "Welcome to Split. Set the name other people will see."
							: "Change how you appear to others and the email you sign in with."}
					</DialogDescription>
				</DialogHeader>

				<form onSubmit={handleNameSubmit} className="flex flex-col gap-1.5">
					<Label htmlFor="account-name">name</Label>
					<div className="flex gap-2">
						<Input
							id="account-name"
							value={nameInput}
							onChange={(e) => setNameInput(e.target.value)}
							disabled={isSavingName}
							autoComplete="name"
							maxLength={80}
							autoFocus
						/>
						<Button
							type="submit"
							disabled={isSavingName || nameUnchanged || !nameInput.trim()}
						>
							{isSavingName ? "saving..." : "save"}
						</Button>
					</div>
				</form>

				<Separator />

				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1">
						<Label>email</Label>
						<p className="text-sm">{email}</p>
					</div>

					{pendingEmail ? (
						<div className="flex flex-col gap-2 border border-border p-3 text-xs">
							<p>
								Switching to <strong>{pendingEmail}</strong>. To finish, sign
								out and sign back in with that address within an hour. Your
								groups and expenses move with you.
							</p>
							<div className="flex gap-2">
								<a
									href="/cdn-cgi/access/logout"
									className="underline underline-offset-4"
								>
									sign out now
								</a>
								<button
									type="button"
									onClick={handleCancelEmailChange}
									disabled={isSavingEmail}
									className="text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:opacity-60"
								>
									cancel change
								</button>
							</div>
						</div>
					) : (
						<form onSubmit={handleEmailSubmit} className="flex flex-col gap-1.5">
							<Label htmlFor="account-email">new email</Label>
							<div className="flex gap-2">
								<Input
									id="account-email"
									type="email"
									placeholder="you@example.com"
									value={emailInput}
									onChange={(e) => setEmailInput(e.target.value)}
									disabled={isSavingEmail}
									autoComplete="email"
								/>
								<Button
									type="submit"
									variant="outline"
									disabled={isSavingEmail || !emailInput.trim()}
								>
									{isSavingEmail ? "saving..." : "change"}
								</Button>
							</div>
							<p className="text-xs text-muted-foreground">
								You'll confirm the new address by signing in with it.
							</p>
						</form>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
