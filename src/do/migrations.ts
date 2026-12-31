export interface DoMigrationConfig {
	journal: {
		entries: {
			idx: number;
			when: number;
			tag: string;
			breakpoints: boolean;
		}[];
	};
	migrations: Record<string, string>;
}

const m0000 = `
CREATE TABLE \`group_meta\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`group_id\` text NOT NULL,
	\`name\` text NOT NULL,
	\`created_by_user_id\` text NOT NULL,
	\`directory_version\` integer DEFAULT 0 NOT NULL,
	\`synced_directory_version\` integer DEFAULT 0 NOT NULL,
	\`next_revision\` integer DEFAULT 1 NOT NULL,
	\`version\` integer DEFAULT 0 NOT NULL,
	\`created_at\` integer NOT NULL,
	\`updated_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE \`member\` (
	\`user_id\` text PRIMARY KEY NOT NULL,
	\`status\` text NOT NULL,
	\`version\` integer DEFAULT 0 NOT NULL,
	\`joined_at\` integer NOT NULL,
	\`removed_at\` integer
);
--> statement-breakpoint
CREATE TABLE \`placeholder\` (
	\`id\` text PRIMARY KEY NOT NULL,
	\`name\` text NOT NULL,
	\`status\` text NOT NULL,
	\`assigned_to_user_id\` text,
	\`version\` integer DEFAULT 0 NOT NULL,
	\`created_at\` integer NOT NULL,
	\`updated_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE \`expense\` (
	\`id\` text PRIMARY KEY NOT NULL,
	\`kind\` text NOT NULL,
	\`description\` text NOT NULL,
	\`amount_cents\` integer NOT NULL,
	\`paid_by_id\` text NOT NULL,
	\`version\` integer DEFAULT 1 NOT NULL,
	\`created_at\` integer NOT NULL,
	\`updated_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX \`expense_created_at_idx\` ON \`expense\` (\`created_at\`);
--> statement-breakpoint
CREATE TABLE \`expense_split\` (
	\`id\` text PRIMARY KEY NOT NULL,
	\`expense_id\` text NOT NULL,
	\`participant_id\` text NOT NULL,
	\`amount_cents\` integer NOT NULL,
	FOREIGN KEY (\`expense_id\`) REFERENCES \`expense\`(\`id\`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`expense_split_expense_participant_unique\` ON \`expense_split\` (\`expense_id\`,\`participant_id\`);
--> statement-breakpoint
CREATE INDEX \`expense_split_participant_idx\` ON \`expense_split\` (\`participant_id\`);
--> statement-breakpoint
CREATE TABLE \`action_history\` (
	\`seq\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	\`id\` text NOT NULL,
	\`actor_user_id\` text NOT NULL,
	\`action_type\` text NOT NULL,
	\`entity_type\` text NOT NULL,
	\`entity_id\` text NOT NULL,
	\`summary_json\` text NOT NULL,
	\`before_json\` text,
	\`after_json\` text,
	\`reverts_seq\` integer,
	\`reverted_by_seq\` integer,
	\`created_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX \`action_history_id_unique\` ON \`action_history\` (\`id\`);
--> statement-breakpoint
CREATE INDEX \`action_history_entity_id_idx\` ON \`action_history\` (\`entity_id\`);
--> statement-breakpoint
CREATE INDEX \`action_history_reverts_seq_idx\` ON \`action_history\` (\`reverts_seq\`);
`;

export const doMigrations: DoMigrationConfig = {
	journal: {
		entries: [
			{
				idx: 0,
				when: 1796000000000,
				tag: "0000_group_ledger",
				breakpoints: true,
			},
		],
	},
	migrations: {
		m0000,
	},
};
