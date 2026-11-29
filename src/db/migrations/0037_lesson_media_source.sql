-- @info - Where a lesson's media comes from, and the job copying it in.
-- Additive and nullable: nothing existing changes, and a lesson with no ingest
-- keeps working exactly as it did.
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS media_source varchar(20);
--> statement-breakpoint
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS drive_file_id varchar(255);
--> statement-breakpoint
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS media_job_id varchar(120);
