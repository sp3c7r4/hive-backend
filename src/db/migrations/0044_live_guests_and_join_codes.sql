/* @info - The guest door (spec 2026-11-29-live-guest-join). Everything here is
 * additive: three nullable/defaulted columns, one enum and one table, so the
 * backend can deploy before the frontend and a session that predates this file
 * keeps working with a null code until it is read. Forward only and idempotent:
 * editing an applied migration makes the runner run it again. */
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS room_code varchar(8);
--> statement-breakpoint
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS passcode_encrypted varchar(255);
--> statement-breakpoint
/* @info - Starts at 1 so every existing row already has a version to sign into
 * an invite token; a rotation increments it and kills every older link. */
ALTER TABLE live_sessions
  ADD COLUMN IF NOT EXISTS passcode_version integer NOT NULL DEFAULT 1;
--> statement-breakpoint
/* @info - The lobby is on unless the host turns it off. Defaulting to true means
 * a session created before this column existed also defaults to the safe answer. */
ALTER TABLE live_sessions
  ADD COLUMN IF NOT EXISTS requires_approval boolean NOT NULL DEFAULT true;
--> statement-breakpoint
/* @info - Partial: a soft-deleted session keeps its code in the row, and two
 * deleted sessions may hold the same one. Only the live rows must be unique. */
CREATE UNIQUE INDEX IF NOT EXISTS uq_live_sessions_room_code
  ON live_sessions (room_code) WHERE deleted_at IS NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'live_guest_status') THEN
    CREATE TYPE live_guest_status AS ENUM ('waiting', 'admitted', 'denied', 'left');
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS live_session_guests (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id integer NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  display_name varchar(60) NOT NULL,
  status live_guest_status NOT NULL DEFAULT 'waiting',
  decided_at timestamptz,
  decided_by integer,
  /* @info - Touched by every lobby poll. The host's list hides a guest whose
   * row is older than 30 seconds, so a closed tab leaves the queue. */
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_live_session_guests_lobby
  ON live_session_guests (session_id, status);
