CREATE TABLE `transaction_activity` (
	`id` integer PRIMARY KEY,
	`transaction_id` text NOT NULL,
	`user_id` text NOT NULL,
	`event` text NOT NULL,
	CONSTRAINT `fk_transaction_activity_transaction_id_transaction_id_fk` FOREIGN KEY (`transaction_id`) REFERENCES `transaction`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_transaction_activity_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `transaction_activity_subject` ON `transaction_activity` (`transaction_id`,`id`);