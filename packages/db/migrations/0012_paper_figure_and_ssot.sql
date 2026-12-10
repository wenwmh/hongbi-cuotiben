ALTER TABLE paper_questions ADD COLUMN IF NOT EXISTS figure_image_key text;
ALTER TABLE paper_questions ADD COLUMN IF NOT EXISTS figure_mode text NOT NULL DEFAULT 'auto';
ALTER TABLE papers ADD COLUMN IF NOT EXISTS source_kind text NOT NULL DEFAULT 'library';
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS answer_sheet_warning text;
