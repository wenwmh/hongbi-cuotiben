-- Metadata-only alterations. Old writers keep knowledge_points as the canonical
-- ordered list (first = primary); no rewriting or guessing legacy classifications.
-- The migration runner disables lock timeouts. Acquire the DDL locks up
-- front or abort this transaction without queuing behind active requests.
LOCK TABLE batches, question_results, questions IN ACCESS EXCLUSIVE MODE NOWAIT;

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
  PRIMARY KEY(result_id,version)
);

-- Use the same revision calculation for legacy rows on read and new snapshots.
CREATE OR REPLACE FUNCTION hongbi_question_revision(q questions) RETURNS text
LANGUAGE sql STABLE STRICT AS $$
  SELECT md5(jsonb_build_array(q.stem_latex, q.options_json, q.structured_options,
    q.parts, q.figure_svg, q.figure_image_key, q.figure_tikz, q.answer_latex)::text)
$$;

-- Freeze topic and revision on the original assessment. Regrading the same
-- question does not move historical mistakes to the latest topic or figure.
CREATE OR REPLACE FUNCTION hongbi_assessment_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.question_id IS NOT DISTINCT FROM NEW.question_id
     AND (OLD.assessed_version IS NOT NULL OR NEW.question_id IS NULL) THEN RETURN NEW; END IF;
  SELECT q.knowledge_points, hongbi_question_revision(q)
    INTO NEW.assessed_topics, NEW.assessed_version
    FROM questions q
    JOIN batches b ON b.owner_id = q.owner_id
    JOIN submissions s ON s.batch_id = b.id
    WHERE q.id = NEW.question_id AND s.id = NEW.submission_id;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER hongbi_freeze_assessment
BEFORE INSERT OR UPDATE OF question_id ON question_results
FOR EACH ROW EXECUTE FUNCTION hongbi_assessment_snapshot();
