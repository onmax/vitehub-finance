ALTER TABLE `transaction_review` ADD `account_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE `transaction_review` SET `account_id` = (SELECT `account_id` FROM `transaction` WHERE `transaction`.`id` = `transaction_review`.`transaction_id`) WHERE `splits` IS NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS `transaction_review_split_idx`;--> statement-breakpoint
CREATE INDEX `transaction_review_split_account_idx` ON `transaction_review` (`account_id`) WHERE "transaction_review"."splits" is not null;