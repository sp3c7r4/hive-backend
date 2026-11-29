/* @info - One row per reaction, deduplicated by the anonymous visitor token the browser keeps,
 * so a reader can add and remove their own reaction but cannot stack the same emoji. No
 * comments: this is the whole social surface of an article. Forward only and idempotent. */
CREATE TABLE IF NOT EXISTS blog_post_reactions (
    id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
    post_id integer NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
    emoji varchar(8) NOT NULL,
    visitor_key varchar(64) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_blog_post_reactions
  ON blog_post_reactions (post_id, emoji, visitor_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_blog_post_reactions_post
  ON blog_post_reactions (post_id);
