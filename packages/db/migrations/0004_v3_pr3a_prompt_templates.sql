-- PR #3A: configurable prompt templates, high-resolution grading option, and batch/paper template bindings
CREATE TABLE IF NOT EXISTS prompt_templates (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('grade', 'extract_paper')),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  body text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS prompt_templates_owner_scope_idx
  ON prompt_templates(owner_id, scope);

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS prompt_template_id text,
  ADD COLUMN IF NOT EXISTS high_res boolean NOT NULL DEFAULT false;

ALTER TABLE papers
  ADD COLUMN IF NOT EXISTS prompt_template_id text;

ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS regrade_options jsonb;

CREATE INDEX IF NOT EXISTS batches_owner_prompt_template_idx
  ON batches(owner_id, prompt_template_id)
  WHERE prompt_template_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS papers_owner_prompt_template_idx
  ON papers(owner_id, prompt_template_id)
  WHERE prompt_template_id IS NOT NULL;
