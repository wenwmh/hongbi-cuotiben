-- Canonical static DDL sync for migrations 0018, 0019, and 0022..0036.
-- Evaluated by sqlc v1.31.1 after 0017_schema.sql, 0020_assignment_question_snapshot.sql,
-- and 0021_submission_asset_hashes.sql so all 13 sqlc packages share a single schema source.

-- 0018: Paper extraction run isolation, recheck audit columns, and submission grading anomalies.
ALTER TABLE papers
  ADD COLUMN IF NOT EXISTS extract_run_id text,
  ADD COLUMN IF NOT EXISTS extract_token text;

ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS recheck_status text,
  ADD COLUMN IF NOT EXISTS recheck_reason text,
  ADD COLUMN IF NOT EXISTS recheck_part_results jsonb;

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS grading_anomalies jsonb;

-- 0019: AI usage quotas, late submission flags, student activation tokens, and provider vision probe state.
CREATE TABLE IF NOT EXISTS ai_usage_quotas (
  scope_key text NOT NULL,
  window_date date NOT NULL,
  request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  total_tokens bigint NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  estimated_cost_usd double precision NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, window_date)
);

CREATE INDEX IF NOT EXISTS ai_usage_quotas_window_date_idx
  ON ai_usage_quotas (window_date);

ALTER TABLE assignments
  ADD COLUMN IF NOT EXISTS allow_late boolean NOT NULL DEFAULT true;

ALTER TABLE assignment_submissions
  ADD COLUMN IF NOT EXISTS is_late boolean NOT NULL DEFAULT false;

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS is_late boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS student_activation_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  class_id text REFERENCES classes(id) ON DELETE SET NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS student_activation_tokens_token_hash_uidx
  ON student_activation_tokens (token_hash);

CREATE INDEX IF NOT EXISTS student_activation_tokens_user_active_idx
  ON student_activation_tokens (user_id, created_at DESC)
  WHERE used_at IS NULL;

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS last_test_status text,
  ADD COLUMN IF NOT EXISTS last_tested_at timestamptz,
  ADD COLUMN IF NOT EXISTS vision_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS vision_tested_at timestamptz,
  ADD COLUMN IF NOT EXISTS tested_config_fingerprint text;

-- 0022: Question difficulty/assessment/SVG review metadata, batch assessment metadata, and result review audit.
ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS difficulty text,
  ADD COLUMN IF NOT EXISTS assessment_source text,
  ADD COLUMN IF NOT EXISTS reviewed_svg_hash text;

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS assessment_date date,
  ADD COLUMN IF NOT EXISTS assessment_source text;

ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS review_hold text,
  ADD COLUMN IF NOT EXISTS review_evidence jsonb,
  ADD COLUMN IF NOT EXISTS assessed_topics jsonb,
  ADD COLUMN IF NOT EXISTS assessed_version text;

CREATE TABLE IF NOT EXISTS result_review_events (
  result_id text NOT NULL REFERENCES question_results(id) ON DELETE CASCADE,
  version timestamptz NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  verdict text NOT NULL,
  score double precision,
  undo_token text,
  PRIMARY KEY (result_id, version)
);

CREATE OR REPLACE FUNCTION hongbi_question_revision(q questions) RETURNS text
LANGUAGE sql STABLE STRICT AS $$
  SELECT md5(jsonb_build_array(q.stem_latex, q.options_json, q.structured_options,
    q.parts, q.figure_svg, q.figure_image_key, q.figure_tikz, q.answer_latex)::text)
$$;

-- 0023: Student onboarding display_name, temporary password deadline, and membership password-reset flag.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS display_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS temporary_password_expires_at timestamptz,
  ADD CONSTRAINT temporary_password_student_only CHECK (temporary_password_expires_at IS NULL OR role = 'student'),
  DROP CONSTRAINT users_username_check,
  ADD CONSTRAINT users_username_check CHECK (
    username COLLATE "C" ~ '^([a-z0-9_.-]{3,64}|[0-9]{1,64}|[a-z][0-9]|[0-9][a-z]|[㐀-䶿一-鿿𠀀-𪛟0-9]{2,64})$'
  );

ALTER TABLE memberships
  ADD COLUMN IF NOT EXISTS allow_password_reset boolean NOT NULL DEFAULT true;

-- 0024: Derived search index failure ledger.
CREATE TABLE IF NOT EXISTS search_index_failures (
  owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  corpus text NOT NULL CHECK (corpus IN ('questions', 'mistakes')),
  source_id text NOT NULL,
  target_space text NOT NULL,
  reason text NOT NULL,
  retryable boolean NOT NULL,
  attempts integer NOT NULL DEFAULT 1,
  failed_at timestamptz NOT NULL DEFAULT now(),
  retry_requested_at timestamptz,
  PRIMARY KEY (owner_id, corpus, source_id)
);

-- 0025: Shared lexical/vector search projection, generations, route bindings, and paper slot undo ledger.
CREATE TABLE IF NOT EXISTS search_documents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('questions', 'mistakes')),
  source_id text NOT NULL,
  part_key text NOT NULL DEFAULT '',
  source_rev bigint NOT NULL DEFAULT 1,
  builder_rev text NOT NULL,
  input_hash text NOT NULL,
  normalized_text text NOT NULL,
  fts_vector tsvector NOT NULL,
  math_keys text[] NOT NULL,
  diagram_text text NOT NULL,
  facets jsonb NOT NULL,
  UNIQUE (owner_id, kind, source_id, part_key)
);

CREATE INDEX IF NOT EXISTS search_documents_fts ON search_documents USING gin(fts_vector);
CREATE INDEX IF NOT EXISTS search_documents_math ON search_documents USING gin(math_keys);
CREATE INDEX IF NOT EXISTS search_documents_trgm ON search_documents USING gin(normalized_text gin_trgm_ops);

CREATE TABLE IF NOT EXISTS search_generations (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  corpus text NOT NULL CHECK (corpus IN ('questions', 'mistakes')),
  space text NOT NULL CHECK (space <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, corpus, id)
);

CREATE TABLE IF NOT EXISTS search_route_bindings (
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  corpus text NOT NULL CHECK (corpus IN ('questions', 'mistakes')),
  active_generation_id text,
  building_generation_id text,
  previous_generation_id text,
  PRIMARY KEY (owner_id, corpus),
  FOREIGN KEY (owner_id, corpus, active_generation_id) REFERENCES search_generations(owner_id, corpus, id),
  FOREIGN KEY (owner_id, corpus, building_generation_id) REFERENCES search_generations(owner_id, corpus, id),
  FOREIGN KEY (owner_id, corpus, previous_generation_id) REFERENCES search_generations(owner_id, corpus, id)
);

CREATE TABLE IF NOT EXISTS search_generation_entries (
  generation_id text NOT NULL REFERENCES search_generations ON DELETE CASCADE,
  document_id bigint NOT NULL REFERENCES search_documents ON DELETE CASCADE,
  input_hash text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'ready', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  next_retry timestamptz DEFAULT now(),
  indexed_at timestamptz,
  PRIMARY KEY (generation_id, document_id)
);

CREATE INDEX IF NOT EXISTS search_work ON search_generation_entries(next_retry) WHERE next_retry IS NOT NULL;
CREATE INDEX IF NOT EXISTS search_entry_doc ON search_generation_entries(document_id);

CREATE TABLE IF NOT EXISTS search_generation_embeddings (
  generation_id text NOT NULL,
  document_id bigint NOT NULL,
  input_hash text NOT NULL,
  embedding vector(1536) NOT NULL,
  PRIMARY KEY (generation_id, document_id),
  FOREIGN KEY (generation_id, document_id) REFERENCES search_generation_entries ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS paper_item_replacements (
  item_id text PRIMARY KEY REFERENCES paper_items ON DELETE CASCADE,
  token text UNIQUE NOT NULL,
  previous_question_id text NOT NULL,
  replacement_id text NOT NULL,
  replaced_at timestamptz NOT NULL,
  part_scores_override jsonb,
  rubric_override jsonb
);

-- 0026: Immutable AI call usage ledger and admin aggregation view.
CREATE TABLE IF NOT EXISTS ai_usage_events (
  call_id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stage text NOT NULL CHECK (stage IN ('grade', 'recheck', 'extract', 'student', 'helper', 'probe')),
  model text NOT NULL,
  input_tokens bigint NOT NULL CHECK (input_tokens >= 0),
  cached_input_tokens bigint NOT NULL CHECK (cached_input_tokens BETWEEN 0 AND input_tokens),
  output_tokens bigint NOT NULL CHECK (output_tokens >= 0),
  cost_usd double precision CHECK (cost_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_usage_events_owner_time_idx ON ai_usage_events (owner_id, created_at);

CREATE OR REPLACE VIEW admin_ai_usage AS
WITH legacy AS (
  SELECT b.owner_id, qr.id, a.ord, a.meta,
    CASE WHEN NULLIF(a.meta->>'callId','') IS NOT NULL THEN 'id:' || (a.meta->>'callId')
         WHEN a.ord > 1 THEN 'extra:' || qr.id || ':' || (a.ord-1)::text
         ELSE concat_ws(':', 'legacy', qr.submission_id, COALESCE(a.meta->>'model',''),
                        COALESCE(a.meta->>'durationMs','0'), COALESCE(a.meta->>'inputTokens','0'),
                        COALESCE(a.meta->>'outputTokens','0')) END AS call_key,
    CASE WHEN a.meta->>'callId' = qr.recheck->'aiMeta'->>'callId'
           OR a.meta->>'callId' LIKE 'recheck-%' THEN 'recheck' ELSE 'grade' END AS stage,
    COALESCE(a.meta->>'model', CASE WHEN a.meta->>'callId' = qr.recheck->'aiMeta'->>'callId'
      THEN qr.recheck->>'model' END, qr.ai_meta->>'model', '') AS model
  FROM question_results qr
  JOIN submissions s ON s.id = qr.submission_id
  JOIN batches b ON b.id = s.batch_id
  CROSS JOIN LATERAL jsonb_array_elements(jsonb_build_array(qr.ai_meta) ||
    CASE WHEN jsonb_typeof(qr.ai_meta->'extraCalls')='array' THEN qr.ai_meta->'extraCalls'
         ELSE '[]'::jsonb END) WITH ORDINALITY a(meta, ord)
  WHERE jsonb_typeof(qr.ai_meta)='object' AND jsonb_typeof(a.meta)='object'
    AND NOT EXISTS (SELECT 1 FROM ai_usage_events e WHERE e.call_id = a.meta->>'callId')
), dedup AS (
  SELECT DISTINCT ON (call_key) owner_id, stage, model,
    CASE WHEN jsonb_typeof(meta->'inputTokens')='number'
      THEN least(greatest(round((meta->>'inputTokens')::numeric),0),9007199254740991)::bigint ELSE 0 END AS input_tokens,
    CASE WHEN jsonb_typeof(meta->'cachedInputTokens')='number'
      THEN least(greatest(round((meta->>'cachedInputTokens')::numeric),0),9007199254740991)::bigint ELSE 0 END AS cached,
    CASE WHEN jsonb_typeof(meta->'outputTokens')='number'
      THEN least(greatest(round((meta->>'outputTokens')::numeric),0),9007199254740991)::bigint ELSE 0 END AS output_tokens,
    CASE WHEN jsonb_typeof(meta->'costUsd')='number'
      THEN least(greatest((meta->>'costUsd')::numeric,0),1000000000000)::double precision END AS cost_usd
  FROM legacy ORDER BY call_key, id, ord
)
SELECT owner_id, stage, model, input_tokens, least(cached,input_tokens) AS cached_input_tokens, output_tokens, cost_usd
FROM dedup
UNION ALL
SELECT owner_id, stage, model, input_tokens, cached_input_tokens, output_tokens, cost_usd
FROM ai_usage_events;

-- 0027: Question evidence separation, immutable revisions, figures, and teacher-curated taxonomy tables.
ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS evidence_image_key text,
  ADD COLUMN IF NOT EXISTS panel_evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS topic_ids jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS question_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  question_id text NOT NULL REFERENCES questions ON DELETE CASCADE,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (question_id, id)
);

CREATE TABLE IF NOT EXISTS question_figures (
  revision_id bigint NOT NULL,
  question_id text NOT NULL,
  panel text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('svg', 'illustration', 'evidence_crop')),
  image_key text,
  svg text,
  gate1 text NOT NULL DEFAULT 'pending',
  gate2 text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (revision_id, panel, kind),
  FOREIGN KEY (question_id, revision_id) REFERENCES question_revisions(question_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS question_figures_by_key ON question_figures(image_key) WHERE image_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS question_figures_history ON question_figures(question_id, revision_id);

CREATE TABLE IF NOT EXISTS taxonomy_nodes (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  subject text NOT NULL DEFAULT '',
  parent_id text,
  name text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  UNIQUE (owner_id, subject, name),
  UNIQUE (owner_id, subject, id),
  FOREIGN KEY (owner_id, subject, parent_id) REFERENCES taxonomy_nodes(owner_id, subject, id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CHECK (parent_id IS DISTINCT FROM id)
);

CREATE TABLE IF NOT EXISTS question_taxonomy_links (
  question_id text NOT NULL REFERENCES questions ON DELETE CASCADE,
  node_id text NOT NULL REFERENCES taxonomy_nodes ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  is_primary boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  PRIMARY KEY (question_id, node_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS question_primary_topic ON question_taxonomy_links(question_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS taxonomy_children ON taxonomy_nodes(parent_id);
CREATE INDEX IF NOT EXISTS questions_topic_ids ON questions USING gin(topic_ids);

-- 0028: Batch report input_revision and ai_summary_revision columns + smart recheck default.
ALTER TABLE batches
  ALTER COLUMN recheck_mode SET DEFAULT 'smart',
  ADD COLUMN IF NOT EXISTS input_revision bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS ai_summary_revision bigint;

-- 0029: Original source page index per paper_item.
ALTER TABLE paper_items
  ADD COLUMN IF NOT EXISTS source_page integer;

-- 0032: Dismissed grading anomalies archive column + multi-module paper/result indexes.
ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS dismissed_grading_anomalies jsonb;

ALTER TABLE paper_items
  DROP CONSTRAINT IF EXISTS paper_items_paper_id_no_key;

CREATE INDEX IF NOT EXISTS paper_items_paper_no_idx
  ON paper_items (paper_id, no);

ALTER TABLE question_results
  DROP CONSTRAINT IF EXISTS question_results_submission_id_question_no_key;

CREATE UNIQUE INDEX IF NOT EXISTS question_results_submission_slot_uidx
  ON question_results (submission_id, COALESCE(paper_item_id, paper_question_id))
  WHERE COALESCE(paper_item_id, paper_question_id) IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS question_results_submission_unslotted_qno_uidx
  ON question_results (submission_id, question_no)
  WHERE paper_item_id IS NULL AND paper_question_id IS NULL;

CREATE INDEX IF NOT EXISTS question_results_submission_qno_idx
  ON question_results (submission_id, question_no);

-- 0036: Structured question trust state columns and hard verified CHECK invariant.
ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS has_answer_conflict boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS math_witness_status text NOT NULL DEFAULT 'not_applicable'
    CHECK (math_witness_status IN ('not_applicable', 'verified', 'unverified', 'falsified')),
  ADD COLUMN IF NOT EXISTS is_placeholder_stem boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS merge_diagnostics jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS detected_student_name text;

ALTER TABLE questions
  ADD CONSTRAINT questions_verified_trust_chk CHECK (
    pool_status <> 'verified'
    OR (
      answer_source IN ('official', 'teacher', 'none')
      AND NOT has_answer_conflict
      AND math_witness_status NOT IN ('unverified', 'falsified')
      AND NOT is_placeholder_stem
    )
  );
