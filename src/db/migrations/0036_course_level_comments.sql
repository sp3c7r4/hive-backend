-- A comment may belong to the course rather than one lesson.
--
-- The rail now reads one thread per course, and a message posted with no lesson
-- open has to live somewhere: `lesson_id` becomes nullable and `course_id` carries
-- the scope for every row, lesson-bound or not. Backfilled from the lesson's module
-- before the column is made required, so existing rows keep their course.
ALTER TABLE lesson_comments ADD COLUMN IF NOT EXISTS course_id integer REFERENCES courses (id) ON DELETE CASCADE;
--> statement-breakpoint
UPDATE lesson_comments c
SET course_id = m.course_id
FROM lessons l
JOIN modules m ON m.id = l.module_id
WHERE c.lesson_id = l.id AND c.course_id IS NULL;
--> statement-breakpoint
ALTER TABLE lesson_comments ALTER COLUMN lesson_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE lesson_comments ALTER COLUMN course_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_lesson_comments_course ON lesson_comments (course_id, created_at);
