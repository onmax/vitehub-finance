ALTER TABLE `transaction` ADD `bank_detail_id` text;--> statement-breakpoint
ALTER TABLE `transaction` ADD `import_key` text;--> statement-breakpoint
CREATE INDEX `transaction_account_import_idx` ON `transaction` (`account_id`,`import_key`);
