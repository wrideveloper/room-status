CREATE TABLE `realtime_channels` (
	`id` text PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL
);--> statement-breakpoint
INSERT OR IGNORE INTO `realtime_channels` (`id`, `revision`) VALUES ('0', 0);
