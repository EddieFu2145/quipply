CREATE TABLE `transcripts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`file_path` text NOT NULL,
	`original_name` text NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`gpa` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
ALTER TABLE `apply_runs` ADD `hidden_at` integer;