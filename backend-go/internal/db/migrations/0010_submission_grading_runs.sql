ALTER TABLE submissions
  ADD COLUMN grading_run_id text,
  ADD COLUMN rendered_page_set_id text,
  ADD COLUMN source_revision text;
