-- Lesson comments and lesson reviews: a discussion and a rating that live next to the lesson.
--
-- Two new tables, nothing existing changes. Both are child rows of lessons and users, so a
-- deleted lesson takes its thread and its ratings with it, and deleting a user does the same.
--
-- Comments are soft deleted: the row keeps its place so the replies under it still read, and
-- the API answers them with a null body. One reply level is enforced in the service, not here,
-- because a CHECK cannot see the parent's own parent without a trigger.
--
-- Reviews are unique per student per lesson. The four constraints are the numeric range (a
-- rating outside it has no meaning on five stars) and the upsert target.
CREATE TABLE IF NOT EXISTS lesson_comments (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  lesson_id integer NOT NULL REFERENCES lessons (id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  parent_id integer REFERENCES lesson_comments (id) ON DELETE CASCADE,
  body text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  deleted_at timestamp
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_lesson_comments_lesson ON lesson_comments (lesson_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_lesson_comments_parent ON lesson_comments (parent_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS lesson_reviews (
  id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  lesson_id integer NOT NULL REFERENCES lessons (id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5),
  note text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_lesson_reviews_user ON lesson_reviews (user_id, lesson_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_lesson_reviews_lesson ON lesson_reviews (lesson_id);
