/* @info - What instructors ask Brain, and what it answered, so quality can be
 * reviewed and a bad answer traced. Forward only and idempotent: editing an
 * applied migration makes the runner run it again. */
CREATE TABLE IF NOT EXISTS ai_brain_logs (
  id serial PRIMARY KEY,
  instructor_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id integer REFERENCES courses(id) ON DELETE SET NULL,
  question text NOT NULL,
  answer text,
  tools_used text[] NOT NULL DEFAULT '{}',
  created_at timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_ai_brain_logs_instructor
  ON ai_brain_logs (instructor_id, created_at);
