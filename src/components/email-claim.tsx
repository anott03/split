"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	confirmEmailClaimAction,
	declineEmailClaimAction,
} from "@/lib/account-actions";
import { runAction } from "@/lib/run-action";

type Props = {
	email: string;
	ownerName: string;
	ownerEmail: string;
};

export function EmailClaim({ email, ownerName, ownerEmail }: Props) {
	const router = useRouter();
	const [isSubmitting, setIsSubmitting] = useState(false);

	async function handle(action: typeof confirmEmailClaimAction) {
		setIsSubmitting(true);
		const result = await runAction(() => action());
		if (!result.ok) {
			setIsSubmitting(false);
			toast.error(result.error);
			return;
		}
		router.refresh();
	}

	return (
		<main className="flex min-h-screen items-center justify-center bg-background font-mono text-foreground">
			<div className="flex flex-col w-full h-screen max-w-250 p-5 border-x border-border">
				<h1 className="mb-4 text-2xl font-semibold font-mono">
					<i>SPLIT.</i>
				</h1>
				<div className="flex-1 w-full flex flex-col justify-center items-center gap-4 text-center">
					<p className="text-sm">
						Move the account <strong>{ownerName}</strong> ({ownerEmail}) to{" "}
						<strong>{email}</strong>?
					</p>
					<p className="max-w-sm text-xs text-muted-foreground">
						After this, you sign in to that account with {email} instead of{" "}
						{ownerEmail}.
					</p>
					<div className="flex gap-2">
						<Button
							onClick={() => handle(confirmEmailClaimAction)}
							disabled={isSubmitting}
						>
							move account
						</Button>
						<Button
							variant="outline"
							onClick={() => handle(declineEmailClaimAction)}
							disabled={isSubmitting}
						>
							this isn't me
						</Button>
					</div>
				</div>
			</div>
		</main>
	);
}
