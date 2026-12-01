import { buttonVariants } from "@/components/ui/button";

export function ExportCsvButton({ groupId }: { groupId: string }) {
	return (
		<a
			href={`/api/groups/${encodeURIComponent(groupId)}/export`}
			download
			className={buttonVariants({ variant: "outline", size: "sm" })}
		>
			export csv
		</a>
	);
}
