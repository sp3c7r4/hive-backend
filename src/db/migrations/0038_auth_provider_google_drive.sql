-- @info - The Drive consent is its own provider row, beside the `google` login row.
-- Alone in this file: an enum value added by ADD VALUE cannot be used in the same
-- transaction that adds it.
ALTER TYPE auth_provider ADD VALUE IF NOT EXISTS 'google-drive';
