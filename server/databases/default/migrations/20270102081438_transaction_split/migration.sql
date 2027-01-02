CREATE TABLE `transaction_split` (
	`transaction_id` text NOT NULL,
	`position` integer NOT NULL,
	`category_id` text,
	`amount_minor` integer NOT NULL,
	CONSTRAINT `transaction_split_pk` PRIMARY KEY(`transaction_id`, `position`),
	CONSTRAINT `fk_transaction_split_transaction_id_transaction_id_fk` FOREIGN KEY (`transaction_id`) REFERENCES `transaction`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_transaction_split_category_id_category_id_fk` FOREIGN KEY (`category_id`) REFERENCES `category`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
INSERT INTO `transaction_split` (`transaction_id`, `position`, `category_id`, `amount_minor`)
SELECT `transaction_id`, part.key, (SELECT `id` FROM `category` WHERE `id` = part.value ->> '$.categoryId'), part.value ->> '$.amountMinor'
FROM `transaction_review`, json_each(`transaction_review`.`splits`) part;
--> statement-breakpoint
DROP INDEX IF EXISTS `transaction_review_split_account_idx`;--> statement-breakpoint
CREATE INDEX `transaction_split_category_idx` ON `transaction_split` (`category_id`);--> statement-breakpoint
ALTER TABLE `transaction_review` DROP COLUMN `splits`;--> statement-breakpoint
ALTER TABLE `transaction_review` DROP COLUMN `account_id`;