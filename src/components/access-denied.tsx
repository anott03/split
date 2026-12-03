import { SignOutButton } from "@/components/sign-out-button";

type Props =
	| { reason: "unauthenticated" }
	| { reason: "sign-up-disabled"; email: string };

function Message(props: Props) {
	if (props.reason === "sign-up-disabled") {
		return (
			<>
				<p className="text-sm">Account creation is currently disabled.</p>
				<p className="text-xs text-muted-foreground">
					There is no Split account for <strong>{props.email}</strong>.
				</p>
				<SignOutButton />
			</>
		);
	}

	return (
		<>
			<p className="text-sm">No Cloudflare Access identity on this request.</p>
			<p className="max-w-sm text-xs text-muted-foreground">
				{process.env.NODE_ENV === "development"
					? "Set SPLIT_DEV_EMAIL in .env.local to sign in locally."
					: "This deployment is not behind Cloudflare Access."}
			</p>
		</>
	);
}

export function AccessDenied(props: Props) {
	return (
		<main className="flex min-h-screen items-center justify-center bg-background font-mono text-foreground">
			<div className="flex flex-col w-full h-screen max-w-250 p-5 border-x border-border">
				<h1 className="mb-4 text-2xl font-semibold font-mono">
					<i>SPLIT.</i>
				</h1>
				<div className="flex-1 w-full flex flex-col justify-center items-center gap-4 text-center">
					<Message {...props} />
				</div>
			</div>
		</main>
	);
}
