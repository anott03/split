-- Sample data for local `alchemy dev` (local D1 + local Durable Objects).
-- Idempotent: safe to run repeatedly against a fresh or existing local DB.
-- Use `SPLIT_DEV_EMAIL=dev@example.com` in `.env.local` to sign in as Alice.
-- All timestamps are Unix seconds, matching Drizzle's SQLite `timestamp` mode.

INSERT OR IGNORE INTO `user` (
	`id`,
	`name`,
	`email`,
	`email_verified`,
	`created_at`,
	`updated_at`
) VALUES
	('user_dev_alice', 'Alice', 'dev@example.com', 1, unixepoch(), unixepoch()),
	('user_dev_bob', 'Bob', 'bob@example.com', 1, unixepoch(), unixepoch()),
	('user_dev_charlie', 'Charlie', 'charlie@example.com', 1, unixepoch(), unixepoch());

INSERT OR IGNORE INTO `user_data` (`user_id`, `is_admin`) VALUES
	('user_dev_alice', 0),
	('user_dev_bob', 0),
	('user_dev_charlie', 0);

INSERT OR IGNORE INTO `app_group` (
	`id`,
	`name`,
	`created_by_user_id`,
	`directory_version`,
	`created_at`,
	`updated_at`
) VALUES (
	'group_weekend_trip',
	'Weekend Trip',
	'user_dev_alice',
	0,
	unixepoch(),
	unixepoch()
);

INSERT OR IGNORE INTO `group_member` (
	`id`,
	`group_id`,
	`user_id`,
	`joined_at`
) VALUES
	('member_weekend_trip_alice', 'group_weekend_trip', 'user_dev_alice', unixepoch()),
	('member_weekend_trip_bob', 'group_weekend_trip', 'user_dev_bob', unixepoch()),
	('member_weekend_trip_charlie', 'group_weekend_trip', 'user_dev_charlie', unixepoch());

-- Legacy D1 expense rows so the lazy D1-to-Durable-Object import path can be
-- exercised locally until group ledger state moves fully into DOs.
INSERT OR IGNORE INTO `expense` (
	`id`,
	`kind`,
	`group_id`,
	`description`,
	`amount_cents`,
	`paid_by_user_id`,
	`created_at`,
	`updated_at`
) VALUES (
	'expense_weekend_trip_rental',
	'expense',
	'group_weekend_trip',
	'Cabin rental',
	9000,
	'user_dev_alice',
	unixepoch(),
	unixepoch()
);

INSERT OR IGNORE INTO `expense_split` (
	`id`,
	`expense_id`,
	`user_id`,
	`amount_cents`
) VALUES
	('split_weekend_trip_rental_alice', 'expense_weekend_trip_rental', 'user_dev_alice', 3000),
	('split_weekend_trip_rental_bob', 'expense_weekend_trip_rental', 'user_dev_bob', 3000),
	('split_weekend_trip_rental_charlie', 'expense_weekend_trip_rental', 'user_dev_charlie', 3000);
