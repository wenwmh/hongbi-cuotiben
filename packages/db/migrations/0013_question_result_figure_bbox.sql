-- Align question_results table with questionResult.figureBbox in @hongbi/schema.
ALTER TABLE question_results ADD COLUMN IF NOT EXISTS figure_bbox jsonb;
