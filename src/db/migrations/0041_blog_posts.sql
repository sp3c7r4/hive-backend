/* @info - Blog posts written by platform admins, served publicly once published.
 * Forward only and idempotent: editing an applied migration makes the runner run it
 * again. */
DO $$ BEGIN
    CREATE TYPE blog_post_status AS ENUM ('draft', 'published');
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS blog_posts (
    id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
    slug varchar(120) NOT NULL,
    title varchar(200) NOT NULL,
    excerpt varchar(300) NOT NULL,
    content text NOT NULL,
    category varchar(40) NOT NULL DEFAULT 'General',
    cover_image_url varchar(500),
    status blog_post_status NOT NULL DEFAULT 'draft',
    published_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS uq_blog_posts_slug ON blog_posts (slug);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_blog_posts_status_published
  ON blog_posts (status, published_at DESC);
