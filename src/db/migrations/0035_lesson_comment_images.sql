-- A comment can carry a picture, with or without a caption.
--
-- Additive and nullable: every existing comment keeps its text and gets a null here.
-- No CHECK tying the two columns together, because the shape is enforced once in the
-- service (a comment needs a body or an image) and a table constraint would have to be
-- rewritten the day a comment gains a second attachment.
ALTER TABLE lesson_comments ADD COLUMN IF NOT EXISTS image_url text;
--> statement-breakpoint
