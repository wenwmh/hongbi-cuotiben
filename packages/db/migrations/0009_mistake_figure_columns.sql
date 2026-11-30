-- These fields are already used by the mistake schema. Fresh installations and
-- older databases must both be able to persist automatically collected mistakes.
ALTER TABLE mistakes ADD COLUMN IF NOT EXISTS figure_image_key text;
ALTER TABLE mistakes ADD COLUMN IF NOT EXISTS figure_mode text NOT NULL DEFAULT 'auto';
