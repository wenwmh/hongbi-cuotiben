-- 0015: Immutable source document pages, first-class spatial provenance regions,
-- missing high-frequency B-tree / GIN indexes, and JSONB figure-key lookup GIN indexes.
-- Fully idempotent so fresh and existing databases converge cleanly.

-- 1. Immutable source document page metadata (retained permanently across paper/submission renders)
CREATE TABLE IF NOT EXISTS document_pages (
  id                 text PRIMARY KEY,
  owner_type         text NOT NULL CHECK (owner_type IN ('paper', 'submission')),
  owner_id           text NOT NULL,
  page_set_id        text NOT NULL,
  page_index         integer NOT NULL CHECK (page_index >= 1 AND page_index <= 200),
  source_file_index  integer NOT NULL DEFAULT 0 CHECK (source_file_index >= 0),
  source_page_no     integer NOT NULL DEFAULT 1 CHECK (source_page_no >= 1),
  printed_page_label text NOT NULL DEFAULT '',
  width_px           integer NOT NULL CHECK (width_px > 0),
  height_px          integer NOT NULL CHECK (height_px > 0),
  rotation_deg       smallint NOT NULL DEFAULT 0 CHECK (rotation_deg IN (0, 90, 180, 270)),
  pdf_matrix         jsonb,
  full_image_key     text NOT NULL,
  preview_image_key  text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_type, owner_id, page_set_id, page_index)
);

CREATE INDEX IF NOT EXISTS document_pages_owner_idx
  ON document_pages (owner_type, owner_id, page_set_id, page_index);

-- 2. First-class spatial regions (stem figures, option figures, part figures, answer regions)
CREATE TABLE IF NOT EXISTS spatial_regions (
  id                   text PRIMARY KEY,
  document_page_id     text NOT NULL REFERENCES document_pages(id) ON DELETE CASCADE,
  target_type          text NOT NULL CHECK (target_type IN (
                         'question_stem_figure', 'option_figure', 'part_figure',
                         'part_option_figure', 'answer_work', 'annotated_figure'
                       )),
  target_id            text NOT NULL,
  sub_key              text NOT NULL DEFAULT '',
  bbox_norm            jsonb NOT NULL,
  raw_reported_page    integer CHECK (raw_reported_page IS NULL OR (raw_reported_page >= 1 AND raw_reported_page <= 200)),
  crop_image_key       text,
  crop_mode            text NOT NULL DEFAULT 'default' CHECK (crop_mode IN ('default', 'option', 'raw_manual', 'answer_slice')),
  origin               text NOT NULL DEFAULT 'ai' CHECK (origin IN ('ai', 'teacher_manual', 'auto_split')),
  verification_status  text NOT NULL DEFAULT 'unverified' CHECK (verification_status IN (
                         'unverified', 'verified', 'clipped_warning', 'overlap_warning', 'page_mismatch_warning', 'rejected'
                       )),
  verification_note    text NOT NULL DEFAULT '',
  diagram_ir_version   text,
  redraw_quality_score real CHECK (redraw_quality_score IS NULL OR (redraw_quality_score >= 0 AND redraw_quality_score <= 1)),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS spatial_regions_target_idx
  ON spatial_regions (target_type, target_id, sub_key);

CREATE INDEX IF NOT EXISTS spatial_regions_target_id_idx
  ON spatial_regions (target_id);

CREATE INDEX IF NOT EXISTS spatial_regions_page_idx
  ON spatial_regions (document_page_id);

CREATE INDEX IF NOT EXISTS spatial_regions_crop_key_idx
  ON spatial_regions (crop_image_key)
  WHERE crop_image_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS spatial_regions_verification_idx
  ON spatial_regions (verification_status)
  WHERE verification_status <> 'verified';

-- 3. Missing high-frequency B-tree & GIN indexes across core operational tables
CREATE INDEX IF NOT EXISTS submissions_status_idx
  ON submissions (status);

CREATE INDEX IF NOT EXISTS submissions_student_idx
  ON submissions (student_id);

CREATE INDEX IF NOT EXISTS question_results_status_idx
  ON question_results (status);

CREATE INDEX IF NOT EXISTS question_results_paper_question_idx
  ON question_results (paper_question_id);

CREATE INDEX IF NOT EXISTS question_results_paper_item_idx
  ON question_results (paper_item_id);

CREATE INDEX IF NOT EXISTS question_results_answer_slice_key_idx
  ON question_results (answer_slice_key)
  WHERE answer_slice_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS batches_paper_idx
  ON batches (paper_id);

CREATE INDEX IF NOT EXISTS batches_owner_created_idx
  ON batches (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS papers_status_idx
  ON papers (status);

CREATE INDEX IF NOT EXISTS papers_owner_created_idx
  ON papers (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS memberships_student_idx
  ON memberships (student_id);

CREATE INDEX IF NOT EXISTS sessions_user_idx
  ON sessions (user_id);

CREATE INDEX IF NOT EXISTS sessions_expires_idx
  ON sessions (expires_at);

CREATE INDEX IF NOT EXISTS mistakes_question_result_idx
  ON mistakes (question_result_id);

CREATE INDEX IF NOT EXISTS mistakes_paper_question_idx
  ON mistakes (paper_question_id);

CREATE INDEX IF NOT EXISTS mistakes_topic_ids_gin_idx
  ON mistakes USING gin (topic_ids);

CREATE INDEX IF NOT EXISTS mistakes_history_result_ids_gin_idx
  ON mistakes USING gin (history_result_ids);

-- 4. JSONB jsonb_path_ops GIN indexes for sub-millisecond figure-key reference lookup
CREATE INDEX IF NOT EXISTS questions_structured_options_gin_idx
  ON questions USING gin (structured_options jsonb_path_ops);

CREATE INDEX IF NOT EXISTS questions_parts_gin_idx
  ON questions USING gin (parts jsonb_path_ops);

CREATE INDEX IF NOT EXISTS paper_questions_structured_options_gin_idx
  ON paper_questions USING gin (structured_options jsonb_path_ops);

CREATE INDEX IF NOT EXISTS paper_questions_parts_gin_idx
  ON paper_questions USING gin (parts jsonb_path_ops);
