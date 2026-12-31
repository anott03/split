import { LogOut } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";

export function SignOutButton() {
	return (
		<a
			href="/cdn-cgi/access/logout"
			className={buttonVariants({ variant: "outline", size: "sm" })}
		>
			<LogOut />
			sign out
		</a>
	);
}
