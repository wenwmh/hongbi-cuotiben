LOCK TABLE batches, submissions, question_results IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE batches
  ALTER COLUMN recheck_mode SET DEFAULT 'smart',
  ADD COLUMN IF NOT EXISTS input_revision bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS ai_summary_revision bigint;

-- The migration establishes the baseline for existing batches.
UPDATE batches SET ai_summary_revision = input_revision
  WHERE ai_summary IS NOT NULL AND ai_summary_revision IS NULL;

-- Invalidate inside the writer's transaction, including undo, split/merge,
-- batch workers and submission replacement. Progress notifications do not count.
CREATE OR REPLACE FUNCTION hongbi_invalidate_report() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_batch text;
BEGIN
  IF TG_TABLE_NAME = 'submissions' THEN
    target_batch := COALESCE(NEW.batch_id, OLD.batch_id);
  ELSE
    SELECT batch_id INTO target_batch FROM submissions WHERE id = COALESCE(NEW.submission_id, OLD.submission_id);
  END IF;
  UPDATE batches SET input_revision = input_revision + 1, ai_summary = NULL, ai_summary_revision = NULL
    WHERE id = target_batch;
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER hongbi_result_revision
AFTER INSERT OR DELETE OR UPDATE OF score, max_score, verdict, status, comment, student_answer_latex,
  part_results, step_scores, recheck, review_hold, assessed_topics, question_no, teacher_overridden
ON question_results FOR EACH ROW EXECUTE FUNCTION hongbi_invalidate_report();

CREATE OR REPLACE TRIGGER hongbi_submission_revision
AFTER INSERT OR DELETE ON submissions FOR EACH ROW EXECUTE FUNCTION hongbi_invalidate_report();

CREATE OR REPLACE TRIGGER hongbi_submission_input_change
AFTER UPDATE OF status, student_id, label, rendered_page_set_id ON submissions FOR EACH ROW
WHEN ((OLD.status, OLD.student_id, OLD.label, OLD.rendered_page_set_id)
  IS DISTINCT FROM (NEW.status, NEW.student_id, NEW.label, NEW.rendered_page_set_id))
EXECUTE FUNCTION hongbi_invalidate_report();

CREATE OR REPLACE FUNCTION hongbi_change_report_standard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.input_revision := OLD.input_revision + 1;
  NEW.ai_summary := NULL;
  NEW.ai_summary_revision := NULL;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER hongbi_batch_standard_change
BEFORE UPDATE OF paper_id, draft_standard, title ON batches FOR EACH ROW
WHEN ((OLD.paper_id, OLD.draft_standard, OLD.title) IS DISTINCT FROM (NEW.paper_id, NEW.draft_standard, NEW.title))
EXECUTE FUNCTION hongbi_change_report_standard();
