CREATE TABLE `catalog_conversation_links` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`task_id` text NOT NULL,
	`is_initial_conversation` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `catalog_projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `catalog_tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `catalog_conversation_links_project_idx` ON `catalog_conversation_links` (`project_id`);--> statement-breakpoint
CREATE INDEX `catalog_conversation_links_task_idx` ON `catalog_conversation_links` (`task_id`);--> statement-breakpoint
CREATE TABLE `catalog_identity` (
	`id` integer PRIMARY KEY NOT NULL,
	`host_id` text NOT NULL,
	CONSTRAINT "catalog_identity_single_row" CHECK("catalog_identity"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE `catalog_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`revision` integer NOT NULL,
	`repository_workspace_id` text NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_projects_repository_workspace_id_unique` ON `catalog_projects` (`repository_workspace_id`);--> statement-breakpoint
CREATE TABLE `catalog_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`revision` integer NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`status` text NOT NULL,
	`status_changed_at` integer NOT NULL,
	`is_pinned` integer NOT NULL,
	`archived_at` integer,
	`linked_issue` text,
	`workspace_id` text,
	`type` text NOT NULL,
	`automation_run_id` text,
	FOREIGN KEY (`project_id`) REFERENCES `catalog_projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `catalog_tasks_project_idx` ON `catalog_tasks` (`project_id`);--> statement-breakpoint
CREATE TABLE `catalog_terminals` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`revision` integer NOT NULL,
	`project_id` text NOT NULL,
	`task_id` text NOT NULL,
	`name` text NOT NULL,
	`shell_id` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `catalog_projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `catalog_tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `catalog_terminals_project_idx` ON `catalog_terminals` (`project_id`);--> statement-breakpoint
CREATE INDEX `catalog_terminals_task_idx` ON `catalog_terminals` (`task_id`);--> statement-breakpoint
CREATE TABLE `catalog_tombstones` (
	`kind` text NOT NULL,
	`id` text NOT NULL,
	`deleted_at` integer NOT NULL,
	PRIMARY KEY(`kind`, `id`)
);
