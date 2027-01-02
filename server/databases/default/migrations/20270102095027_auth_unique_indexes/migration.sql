DROP INDEX IF EXISTS `passkey_credential_idx`;--> statement-breakpoint
CREATE UNIQUE INDEX `account_providerId_accountId_uidx` ON `account` (`provider_id`,`account_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `passkey_credentialID_uidx` ON `passkey` (`credential_id`);