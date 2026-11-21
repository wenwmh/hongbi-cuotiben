-- PR #2: pg_trgm Chinese/math full-text search, vector space isolation, mastered & persisted similar items, batch AI summary
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS paper_questions_trgm_idx
  ON paper_questions USING gin (normalized_text gin_trgm_ops);

CREATE INDEX IF NOT EXISTS mistakes_trgm_idx
  ON mistakes USING gin ((title || ' ' || normalized_text) gin_trgm_ops);

ALTER TABLE paper_questions
  ADD COLUMN IF NOT EXISTS embedding_space text NOT NULL DEFAULT '';

ALTER TABLE mistakes
  ADD COLUMN IF NOT EXISTS embedding_space text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mastered boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS similar_items jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS ai_summary jsonb;
