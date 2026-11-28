-- @info - A Drive grant belongs to a Hive user, not to a Google account: two
-- instructors can share one school Drive, and the global (provider, account)
-- index refused the second one with a duplicate key. Uniqueness for the drive
-- provider moves to (user_id, provider); the login providers keep the old rule.

--> statement-breakpoint
DROP INDEX IF EXISTS "uq_user_credential_provider";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_user_credential_provider"
	ON "user_credentials" ("provider", "provider_account_id")
	WHERE "provider" <> 'google-drive';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_user_credential_drive_user"
	ON "user_credentials" ("user_id", "provider")
	WHERE "provider" = 'google-drive';
