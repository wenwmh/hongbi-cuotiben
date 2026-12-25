-- Canonical PostgreSQL 16 schema snapshot matching backend-go/internal/db/migrations/0000..0017.
-- Used by sqlc for compile-time query verification; live databases & tests apply embedded migrations directly.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE users (
  id text PRIMARY KEY,
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_.-]{3,64}$'),
  role text NOT NULL CHECK (role IN ('admin', 'teacher', 'student')),
  password_hash text NOT NULL,
  auth_version integer NOT NULL DEFAULT 1,
  disabled boolean NOT NULL DEFAULT false,
  prefs jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  auth_version integer NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE providers (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  api text NOT NULL CHECK (api IN ('openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai')),
  base_url text NOT NULL,
  model text NOT NULL,
  thinking text NOT NULL DEFAULT 'off' CHECK (thinking IN ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
  embedding_model text,
  encrypted_key text NOT NULL,
  shared boolean NOT NULL DEFAULT false,
  input_cost double precision NOT NULL DEFAULT 0,
  output_cost double precision NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL
);

CREATE TABLE prompt_templates (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  scope text NOT NULL CHECK (scope IN ('grade', 'extract_paper')),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  body text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE classes (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  code text NOT NULL UNIQUE CHECK (code ~ '^[0-9]{6}$'),
  created_at timestamptz NOT NULL
);

CREATE TABLE memberships (
  id text PRIMARY KEY,
  class_id text NOT NULL REFERENCES classes ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  joined_at timestamptz NOT NULL,
  UNIQUE (class_id, student_id)
);

CREATE TABLE papers (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  title text NOT NULL,
  subject text NOT NULL DEFAULT '',
  source_files jsonb NOT NULL,
  answer_files jsonb NOT NULL DEFAULT '[]'::jsonb,
  page_count integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('queued', 'extracting', 'done', 'failed')),
  progress_text text NOT NULL DEFAULT '',
  error text,
  prompt_template_id text,
  source_kind text NOT NULL DEFAULT 'library',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE questions (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  pool_status text NOT NULL DEFAULT 'verified' CHECK (pool_status IN ('verified', 'candidate', 'incomplete')),
  subject text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'written' CHECK (kind IN ('choice', 'boolean', 'fill', 'written')),
  default_max_score double precision NOT NULL DEFAULT 5,
  stem_latex text NOT NULL,
  options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  structured_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  option_layout text NOT NULL DEFAULT 'auto' CHECK (option_layout IN ('auto', 'inline-4', 'grid-2', 'list', 'in_stem_figure')),
  parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  answer_latex text NOT NULL DEFAULT '',
  analysis_latex text NOT NULL DEFAULT '',
  answer_source text NOT NULL DEFAULT 'none' CHECK (answer_source IN ('official', 'ai_generated', 'teacher', 'none')),
  figure_kind text NOT NULL DEFAULT 'none' CHECK (figure_kind IN ('none', 'geometry', 'function_plot', 'chart', 'circuit', 'illustration')),
  diagram_spec jsonb,
  figure_svg text,
  figure_tikz text,
  figure_caption text,
  figure_image_key text,
  figure_mode text NOT NULL DEFAULT 'auto' CHECK (figure_mode IN ('auto', 'image', 'svg')),
  knowledge_points jsonb NOT NULL DEFAULT '[]'::jsonb,
  rubric jsonb NOT NULL DEFAULT '[]'::jsonb,
  content_fingerprint text NOT NULL DEFAULT '',
  variant_of_id text REFERENCES questions ON DELETE SET NULL,
  usage_count integer NOT NULL DEFAULT 0,
  normalized_text text NOT NULL DEFAULT '',
  embedding vector(1536),
  embedding_space text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE paper_items (
  id text PRIMARY KEY,
  paper_id text NOT NULL REFERENCES papers ON DELETE CASCADE,
  question_id text NOT NULL REFERENCES questions ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  order_index integer NOT NULL,
  no text NOT NULL,
  max_score double precision NOT NULL,
  part_scores_override jsonb,
  rubric_override jsonb,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (paper_id, no)
);

CREATE FUNCTION hongbi_apply_part_scores_override(parts jsonb, part_scores_override jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN part_scores_override IS NOT NULL
         AND jsonb_typeof(part_scores_override) = 'object'
         AND parts IS NOT NULL
         AND jsonb_typeof(parts) = 'array'
    THEN COALESCE((
      SELECT jsonb_agg(
        CASE
          WHEN (elem->>'id') IS NOT NULL
               AND part_scores_override ? (elem->>'id')
               AND jsonb_typeof(part_scores_override->(elem->>'id')) = 'number'
          THEN jsonb_set(elem, '{maxScore}', part_scores_override->(elem->>'id'))
          ELSE elem
        END
        ORDER BY ord
      )
      FROM jsonb_array_elements(parts) WITH ORDINALITY AS t(elem, ord)
    ), '[]'::jsonb)
    ELSE parts
  END;
$$;

CREATE VIEW paper_questions AS
SELECT
  pi.id,
  pi.paper_id,
  pi.owner_id,
  pi.order_index,
  pi.no,
  q.kind,
  pi.max_score,
  q.stem_latex,
  q.options_json,
  q.answer_latex,
  q.analysis_latex,
  q.figure_svg,
  q.figure_tikz,
  q.figure_caption,
  q.knowledge_points,
  q.normalized_text,
  q.embedding,
  pi.created_at,
  GREATEST(pi.updated_at, q.updated_at) AS updated_at,
  q.embedding_space,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.figure_image_key,
  q.figure_mode,
  pi.question_id,
  q.structured_options,
  q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override) AS parts,
  q.answer_source,
  q.figure_kind,
  q.diagram_spec
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id;

CREATE TABLE batches (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  title text NOT NULL,
  class_id text REFERENCES classes ON DELETE SET NULL,
  paper_id text REFERENCES papers ON DELETE SET NULL,
  provider_id text REFERENCES providers ON DELETE SET NULL,
  reference_text text NOT NULL DEFAULT '',
  reference_files jsonb NOT NULL DEFAULT '[]'::jsonb,
  instructions text NOT NULL DEFAULT '',
  published boolean NOT NULL DEFAULT false,
  show_answers boolean NOT NULL DEFAULT false,
  ai_summary jsonb,
  prompt_template_id text,
  high_res boolean NOT NULL DEFAULT false,
  solve_before_grade boolean NOT NULL DEFAULT false,
  draft_standard jsonb,
  recheck_mode text NOT NULL DEFAULT 'off' CHECK (recheck_mode IN ('off', 'smart')),
  request_id text,
  request_fingerprint text,
  created_at timestamptz NOT NULL
);

CREATE TABLE submissions (
  id text PRIMARY KEY,
  batch_id text NOT NULL REFERENCES batches ON DELETE CASCADE,
  student_id text REFERENCES users ON DELETE SET NULL,
  label text NOT NULL,
  source_files jsonb NOT NULL,
  page_count integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('queued', 'grading', 'done', 'failed')),
  progress_text text NOT NULL DEFAULT '',
  error text,
  total_score double precision,
  max_score double precision,
  needs_review_count integer NOT NULL DEFAULT 0,
  export_key text,
  export_detailed_key text,
  request_id text,
  request_fingerprint text,
  processing_token text,
  grading_run_id text,
  rendered_page_set_id text,
  source_revision text,
  answer_sheet_warning text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE question_results (
  id text PRIMARY KEY,
  submission_id text NOT NULL REFERENCES submissions ON DELETE CASCADE,
  paper_question_id text REFERENCES paper_items(id) ON DELETE SET NULL,
  question_id text REFERENCES questions ON DELETE SET NULL,
  paper_item_id text REFERENCES paper_items ON DELETE SET NULL,
  order_index integer NOT NULL,
  question_no text NOT NULL,
  page integer NOT NULL DEFAULT 1,
  pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  anchor_y double precision CHECK (anchor_y BETWEEN 0 AND 1000),
  verdict text NOT NULL CHECK (verdict IN ('correct', 'partial', 'wrong', 'blank', 'review')),
  score double precision,
  max_score double precision NOT NULL,
  status text NOT NULL CHECK (status IN ('ok', 'needs_review', 'regrading')),
  student_answer_latex text NOT NULL DEFAULT '',
  selected_option text,
  answer_regions jsonb NOT NULL DEFAULT '[]'::jsonb,
  answer_slice_key text,
  part_results jsonb NOT NULL DEFAULT '[]'::jsonb,
  comment text NOT NULL DEFAULT '',
  wrong_excerpt_latex text,
  student_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  step_scores jsonb NOT NULL DEFAULT '[]'::jsonb,
  step_scores_overridden boolean NOT NULL DEFAULT false,
  error_tag text,
  teacher_overridden boolean NOT NULL DEFAULT false,
  ai_meta jsonb,
  regrade_options jsonb,
  recheck jsonb,
  updated_at timestamptz NOT NULL,
  UNIQUE (submission_id, question_no)
);

CREATE TABLE assignments (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  class_id text NOT NULL REFERENCES classes ON DELETE CASCADE,
  batch_id text NOT NULL UNIQUE REFERENCES batches ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  due_at timestamptz,
  allow_resubmit boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE assignment_submissions (
  id text PRIMARY KEY,
  assignment_id text NOT NULL REFERENCES assignments ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  submission_id text UNIQUE REFERENCES submissions ON DELETE SET NULL,
  files jsonb NOT NULL DEFAULT '[]'::jsonb,
  note text NOT NULL DEFAULT '',
  revision integer NOT NULL DEFAULT 1,
  state text NOT NULL CHECK (state IN ('submitted', 'grading', 'graded', 'returned')),
  teacher_note text NOT NULL DEFAULT '',
  submitted_at timestamptz NOT NULL,
  returned_at timestamptz,
  updated_at timestamptz NOT NULL,
  UNIQUE (assignment_id, student_id)
);

CREATE TABLE topics (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  title text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE mistakes (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  question_result_id text REFERENCES question_results ON DELETE SET NULL,
  paper_question_id text REFERENCES paper_items(id) ON DELETE SET NULL,
  question_id text REFERENCES questions ON DELETE SET NULL,
  title text NOT NULL,
  stem_latex text NOT NULL,
  student_wrong_latex text NOT NULL DEFAULT '',
  analysis_latex text NOT NULL DEFAULT '',
  figure_svg text,
  figure_image_key text,
  figure_mode text NOT NULL DEFAULT 'auto',
  topic_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  favorite boolean NOT NULL DEFAULT false,
  mastered boolean NOT NULL DEFAULT false,
  corrections jsonb NOT NULL DEFAULT '[]'::jsonb,
  similar_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  attempt_count integer NOT NULL DEFAULT 1,
  history_result_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  normalized_text text NOT NULL DEFAULT '',
  embedding vector(1536),
  embedding_space text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE document_pages (
  id text PRIMARY KEY,
  owner_type text NOT NULL CHECK (owner_type IN ('paper', 'submission')),
  owner_id text NOT NULL,
  page_set_id text NOT NULL,
  page_index integer NOT NULL CHECK (page_index >= 1 AND page_index <= 200),
  source_file_index integer NOT NULL DEFAULT 0 CHECK (source_file_index >= 0),
  source_page_no integer NOT NULL DEFAULT 1 CHECK (source_page_no >= 1),
  printed_page_label text NOT NULL DEFAULT '',
  width_px integer NOT NULL CHECK (width_px > 0),
  height_px integer NOT NULL CHECK (height_px > 0),
  rotation_deg smallint NOT NULL DEFAULT 0 CHECK (rotation_deg IN (0, 90, 180, 270)),
  pdf_matrix jsonb,
  full_image_key text NOT NULL,
  preview_image_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_type, owner_id, page_set_id, page_index)
);

CREATE TABLE spatial_regions (
  id text PRIMARY KEY,
  document_page_id text NOT NULL REFERENCES document_pages(id) ON DELETE CASCADE,
  target_type text NOT NULL CHECK (target_type IN (
    'question_stem_figure', 'option_figure', 'part_figure',
    'part_option_figure', 'answer_work', 'annotated_figure'
  )),
  target_id text NOT NULL,
  sub_key text NOT NULL DEFAULT '',
  bbox_norm jsonb NOT NULL,
  raw_reported_page integer CHECK (raw_reported_page IS NULL OR (raw_reported_page >= 1 AND raw_reported_page <= 200)),
  crop_image_key text,
  crop_mode text NOT NULL DEFAULT 'default' CHECK (crop_mode IN ('default', 'option', 'raw_manual', 'answer_slice')),
  origin text NOT NULL DEFAULT 'ai' CHECK (origin IN ('ai', 'teacher_manual', 'auto_split')),
  verification_status text NOT NULL DEFAULT 'unverified' CHECK (verification_status IN (
    'unverified', 'verified', 'clipped_warning', 'overlap_warning', 'page_mismatch_warning', 'rejected'
  )),
  verification_note text NOT NULL DEFAULT '',
  diagram_ir_version text,
  redraw_quality_score real CHECK (redraw_quality_score IS NULL OR (redraw_quality_score >= 0 AND redraw_quality_score <= 1)),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
