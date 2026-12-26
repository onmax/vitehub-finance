CREATE INDEX `budget_owner_idx` ON `budget` (`owner_id`);--> statement-breakpoint
CREATE INDEX `budget_category_idx` ON `budget` (`category_id`);--> statement-breakpoint
CREATE INDEX `connection_owner_idx` ON `connection` (`owner_id`);--> statement-breakpoint
CREATE INDEX `finance_setup_user_idx` ON `finance_setup` (`user_id`);--> statement-breakpoint
CREATE INDEX `financial_account_owner_idx` ON `financial_account` (`owner_id`);--> statement-breakpoint
CREATE INDEX `forecast_plan_owner_idx` ON `forecast_plan` (`owner_id`);--> statement-breakpoint
CREATE INDEX `goal_owner_idx` ON `goal` (`owner_id`);--> statement-breakpoint
CREATE INDEX `goal_account_idx` ON `goal` (`account_id`);--> statement-breakpoint
CREATE INDEX `invitation_inviter_idx` ON `invitation` (`inviter_id`);--> statement-breakpoint
CREATE INDEX `recurring_household_idx` ON `recurring` (`household_id`);--> statement-breakpoint
CREATE INDEX `recurring_category_idx` ON `recurring` (`category_id`);--> statement-breakpoint
CREATE INDEX `rule_category_idx` ON `rule` (`category_id`);--> statement-breakpoint
CREATE INDEX `transaction_category_idx` ON `transaction` (`category_id`) WHERE "transaction"."category_id" is not null;--> statement-breakpoint
CREATE INDEX `transaction_ai_guess_idx` ON `transaction` (`ai_guess_id`) WHERE "transaction"."ai_guess_id" is not null;--> statement-breakpoint
CREATE INDEX `transaction_activity_user_idx` ON `transaction_activity` (`user_id`);--> statement-breakpoint
CREATE INDEX `transaction_review_reviewer_idx` ON `transaction_review` (`reviewed_by`);