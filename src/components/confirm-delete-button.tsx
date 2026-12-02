"use client";

import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";

const CONFIRM_TIMEOUT_MS = 4000;

type Props = {
	onConfirm: () => void;
	disabled?: boolean;
	label: string;
};

// Two-step delete: the first click arms the button, the second deletes.
// Clicking elsewhere, pressing Escape, or waiting a few seconds disarms it.
export function ConfirmDeleteButton({ onConfirm, disabled, label }: Props) {
	const [confirming, setConfirming] = useState(false);

	useEffect(() => {
		if (!confirming) return;
		const timeout = setTimeout(() => setConfirming(false), CONFIRM_TIMEOUT_MS);
		return () => clearTimeout(timeout);
	}, [confirming]);

	if (confirming && !disabled) {
		return (
			<Button
				variant="destructive"
				size="sm"
				autoFocus
				onClick={() => {
					setConfirming(false);
					onConfirm();
				}}
				onBlur={() => setConfirming(false)}
				onKeyDown={(event) => {
					if (event.key === "Escape") setConfirming(false);
				}}
				aria-label={`confirm ${label}`}
				className="font-mono lowercase"
			>
				<Trash2 />
				confirm
			</Button>
		);
	}

	return (
		<Button
			variant="ghost"
			size="icon-sm"
			onClick={() => setConfirming(true)}
			disabled={disabled}
			aria-label={label}
		>
			<Trash2 />
		</Button>
	);
}
