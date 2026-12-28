-- Only derived state. Never store question content, credentials or upstream bodies.
CREATE TABLE IF NOT EXISTS search_index_failures (
  owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  corpus text NOT NULL CHECK (corpus IN ('questions','mistakes')),
  source_id text NOT NULL,
  target_space text NOT NULL,
  reason text NOT NULL,
  retryable boolean NOT NULL,
  attempts integer NOT NULL DEFAULT 1,
  failed_at timestamptz NOT NULL DEFAULT now(),
  retry_requested_at timestamptz,
  PRIMARY KEY (owner_id, corpus, source_id)
);

CREATE OR REPLACE FUNCTION hongbi_clear_index_failure() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Business mutations may SET the same text again (favorite, score, etc).
  -- Preserve the failure until its input changes or indexing succeeds.
  IF TG_OP = 'UPDATE' AND OLD.owner_id = NEW.owner_id
     AND OLD.normalized_text = NEW.normalized_text AND OLD.stem_latex = NEW.stem_latex THEN
    IF TG_TABLE_NAME = 'mistakes' THEN
      RETURN NULL;
    END IF;
    IF OLD.options_json = NEW.options_json AND OLD.structured_options = NEW.structured_options
       AND OLD.parts = NEW.parts AND OLD.knowledge_points = NEW.knowledge_points THEN
      RETURN NULL;
    END IF;
  END IF;
  DELETE FROM search_index_failures
  WHERE owner_id = OLD.owner_id AND corpus = TG_TABLE_NAME AND source_id = OLD.id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS clear_question_index_failure ON questions;
CREATE TRIGGER clear_question_index_failure
AFTER DELETE OR UPDATE OF stem_latex, options_json, structured_options, parts, knowledge_points, normalized_text, owner_id
ON questions FOR EACH ROW EXECUTE FUNCTION hongbi_clear_index_failure();

DROP TRIGGER IF EXISTS clear_mistake_index_failure ON mistakes;
CREATE TRIGGER clear_mistake_index_failure
AFTER DELETE OR UPDATE OF stem_latex, normalized_text, owner_id
ON mistakes FOR EACH ROW EXECUTE FUNCTION hongbi_clear_index_failure();
