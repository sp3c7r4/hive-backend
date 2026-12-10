/* @info - Hive Forms interactive mode (spec 2026-12-10). One boolean, default false, so every existing
 * form keeps its classic layout and an old frontend that ignores the field is unaffected. */
ALTER TABLE "forms" ADD COLUMN IF NOT EXISTS "interactive" boolean NOT NULL DEFAULT false;
