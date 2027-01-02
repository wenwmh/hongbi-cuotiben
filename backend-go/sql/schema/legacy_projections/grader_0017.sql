-- Preserves sqlcgen.{Batch,Submission,QuestionResult} struct collapsing for internal/grader
-- whose frozen grading_read.sql lists the core 0017 columns of these three tables explicitly.
ALTER TABLE batches
  DROP COLUMN assessment_date,
  DROP COLUMN assessment_source,
  DROP COLUMN input_revision,
  DROP COLUMN ai_summary_revision;

ALTER TABLE submissions
  DROP COLUMN grading_anomalies,
  DROP COLUMN is_late,
  DROP COLUMN dismissed_grading_anomalies,
  DROP COLUMN detected_student_name;

ALTER TABLE question_results
  DROP COLUMN recheck_status,
  DROP COLUMN recheck_reason,
  DROP COLUMN recheck_part_results,
  DROP COLUMN review_hold,
  DROP COLUMN review_evidence,
  DROP COLUMN assessed_topics,
  DROP COLUMN assessed_version;
