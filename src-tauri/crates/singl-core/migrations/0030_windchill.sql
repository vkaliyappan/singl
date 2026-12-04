-- Windchill REST client: environments, saved requests in collections, call history.
CREATE TABLE `wc_environments` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL UNIQUE,
	`baseUrl` text NOT NULL,
	`apiVersion` text DEFAULT '' NOT NULL,
	`protected` integer DEFAULT 0 NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`variables` text DEFAULT '{}' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
CREATE TABLE `wc_collections` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`variables` text DEFAULT '{}' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
CREATE TABLE `wc_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`collectionId` text NOT NULL REFERENCES `wc_collections`(`id`) ON DELETE CASCADE,
	`name` text NOT NULL,
	`method` text DEFAULT 'GET' NOT NULL,
	`url` text DEFAULT '' NOT NULL,
	`query` text DEFAULT '[]' NOT NULL,
	`headers` text DEFAULT '[]' NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`extracts` text DEFAULT '[]' NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
CREATE INDEX `wc_requests_collection` ON `wc_requests` (`collectionId`, `position`);
CREATE TABLE `wc_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`envId` text DEFAULT '' NOT NULL,
	`envName` text DEFAULT '' NOT NULL,
	`requestId` text DEFAULT '' NOT NULL,
	`requestName` text DEFAULT '' NOT NULL,
	`source` text DEFAULT 'ui' NOT NULL,
	`method` text NOT NULL,
	`url` text NOT NULL,
	`requestHeaders` text DEFAULT '[]' NOT NULL,
	`requestBody` text DEFAULT '' NOT NULL,
	`status` integer DEFAULT 0 NOT NULL,
	`responseHeaders` text DEFAULT '[]' NOT NULL,
	`responseBody` text DEFAULT '' NOT NULL,
	`durationMs` integer DEFAULT 0 NOT NULL,
	`error` text DEFAULT '' NOT NULL,
	`createdAt` integer NOT NULL
);
CREATE INDEX `wc_history_created` ON `wc_history` (`createdAt`);
