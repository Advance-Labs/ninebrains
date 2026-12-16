CREATE TABLE `host_catalog_hidden_projects` (
	`project_id` text PRIMARY KEY NOT NULL,
	`ssh_connection_id` text NOT NULL,
	`hidden_at` integer NOT NULL,
	FOREIGN KEY (`ssh_connection_id`) REFERENCES `ssh_connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `host_catalog_project_merges` (
	`old_project_id` text PRIMARY KEY NOT NULL,
	`new_project_id` text NOT NULL,
	`merged_at` integer NOT NULL,
	`view_state_moved_at` integer
);
--> statement-breakpoint
CREATE TABLE `host_catalog_records` (
	`ssh_connection_id` text NOT NULL,
	`kind` text NOT NULL,
	`record_id` text NOT NULL,
	PRIMARY KEY(`ssh_connection_id`, `kind`, `record_id`),
	FOREIGN KEY (`ssh_connection_id`) REFERENCES `ssh_connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `host_catalog_state` (
	`ssh_connection_id` text PRIMARY KEY NOT NULL,
	`host_id` text,
	`imported_at` integer,
	FOREIGN KEY (`ssh_connection_id`) REFERENCES `ssh_connections`(`id`) ON UPDATE no action ON DELETE cascade
);
