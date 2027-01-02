-- 0036: Bind active grading_anomalies to an explicit per-persistence version token (Issue #218).
-- Ensures A->B and A->B->A re-grading both rotate the version, while unrelated metadata updates
-- (student_id, label, needs_review_count, export keys) preserve the active anomaly version.

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS grading_anomalies_version text;

CREATE OR REPLACE FUNCTION submissions_sync_grading_anomalies_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  has_anomalies boolean;
BEGIN
  has_anomalies :=
    NEW.grading_anomalies IS NOT NULL
    AND jsonb_typeof(NEW.grading_anomalies) = 'array'
    AND jsonb_array_length(NEW.grading_anomalies) > 0;

  IF NOT has_anomalies THEN
    NEW.grading_anomalies_version := NULL;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.grading_anomalies_version IS NULL OR btrim(NEW.grading_anomalies_version) = '' THEN
      NEW.grading_anomalies_version := pg_catalog.gen_random_uuid()::text;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.grading_anomalies_version IS DISTINCT FROM OLD.grading_anomalies_version
     AND NEW.grading_anomalies_version IS NOT NULL
     AND btrim(NEW.grading_anomalies_version) <> '' THEN
    RETURN NEW;
  END IF;

  IF NEW.grading_anomalies IS DISTINCT FROM OLD.grading_anomalies
     OR NEW.grading_anomalies_version IS NULL
     OR btrim(NEW.grading_anomalies_version) = '' THEN
    NEW.grading_anomalies_version := pg_catalog.gen_random_uuid()::text;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_submissions_grading_anomalies_version
  BEFORE INSERT OR UPDATE ON submissions
  FOR EACH ROW
  EXECUTE FUNCTION submissions_sync_grading_anomalies_version();

UPDATE submissions
SET grading_anomalies_version = CASE
  WHEN grading_anomalies IS NOT NULL
    AND jsonb_typeof(grading_anomalies) = 'array'
    AND jsonb_array_length(grading_anomalies) > 0
  THEN COALESCE(NULLIF(btrim(grading_anomalies_version), ''), pg_catalog.gen_random_uuid()::text)
  ELSE NULL
END
WHERE (
  grading_anomalies IS NOT NULL
  AND jsonb_typeof(grading_anomalies) = 'array'
  AND jsonb_array_length(grading_anomalies) > 0
  AND (grading_anomalies_version IS NULL OR btrim(grading_anomalies_version) = '')
) OR (
  (grading_anomalies IS NULL OR jsonb_typeof(grading_anomalies) <> 'array' OR jsonb_array_length(grading_anomalies) = 0)
  AND grading_anomalies_version IS NOT NULL
);
