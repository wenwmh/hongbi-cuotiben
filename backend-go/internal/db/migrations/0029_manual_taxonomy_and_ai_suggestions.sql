-- 0029: Teacher-curated taxonomy nodes + AI candidate suggestions.
-- Writing questions.knowledge_points (e.g. from AI extraction) must NOT auto-create
-- permanent taxonomy_nodes rows. Only existing official taxonomy_nodes are linked into
-- topic_ids / question_taxonomy_links; unmatched strings stay in knowledge_points as
-- candidate suggestions until the teacher adopts or creates an official taxonomy node.

CREATE OR REPLACE FUNCTION question_topics() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='INSERT' AND NEW.topic_ids<>'[]' OR TG_OP='UPDATE' AND NEW.topic_ids IS DISTINCT FROM OLD.topic_ids)
    AND (TG_OP='INSERT' AND NEW.knowledge_points='[]' OR TG_OP='UPDATE' AND NEW.knowledge_points=OLD.knowledge_points) THEN
    SELECT coalesce(jsonb_agg(n.name ORDER BY pos),'[]') INTO NEW.knowledge_points
    FROM jsonb_array_elements_text(NEW.topic_ids) WITH ORDINALITY t(id,pos)
    JOIN taxonomy_nodes n ON n.id=t.id AND n.owner_id=NEW.owner_id AND n.subject=NEW.subject;
    IF jsonb_array_length(NEW.knowledge_points)<>jsonb_array_length(NEW.topic_ids) THEN
      RAISE EXCEPTION 'invalid question topic';
    END IF;
  END IF;
  IF jsonb_typeof(NEW.knowledge_points)='array' THEN
    SELECT coalesce(jsonb_agg(id ORDER BY first_pos),'[]') INTO NEW.topic_ids
    FROM (
      SELECT n.id, min(pos) AS first_pos
      FROM jsonb_array_elements_text(NEW.knowledge_points) WITH ORDINALITY t(name,pos)
      JOIN taxonomy_nodes n ON n.owner_id=NEW.owner_id AND n.subject=NEW.subject AND n.name=t.name
      WHERE btrim(n.name)<>''
      GROUP BY n.id
    ) matched;
  END IF;
  RETURN NEW;
END $$;

-- When a teacher creates or adopts an official taxonomy node, automatically bind
-- existing owned questions in that subject that already carry this candidate name.
CREATE OR REPLACE FUNCTION taxonomy_node_adopt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q record;
BEGIN
  IF btrim(NEW.name)='' THEN
    RETURN NULL;
  END IF;
  FOR q IN
    SELECT id FROM questions
    WHERE owner_id=NEW.owner_id AND subject=NEW.subject
      AND jsonb_typeof(knowledge_points)='array'
      AND knowledge_points ? NEW.name
      AND NOT (topic_ids ? NEW.id)
    ORDER BY id COLLATE "C" FOR UPDATE
  LOOP
    UPDATE questions SET knowledge_points=knowledge_points, updated_at=clock_timestamp()
    WHERE id=q.id;
    DELETE FROM question_taxonomy_links WHERE question_id=q.id;
    INSERT INTO question_taxonomy_links(question_id,node_id,is_primary,sort_order)
      SELECT q.id,id,min(pos)=1,min(pos)
      FROM jsonb_array_elements_text((SELECT topic_ids FROM questions WHERE id=q.id)) WITH ORDINALITY x(id,pos)
      GROUP BY id;
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER taxonomy_node_inserted AFTER INSERT ON taxonomy_nodes
  FOR EACH ROW EXECUTE FUNCTION taxonomy_node_adopt();

-- Clean up unlinked flat auto-generated nodes left behind by 0027's old auto-insert trigger,
-- while preserving all nodes linked to questions, organized into parent-child trees, or custom-sorted.
DELETE FROM taxonomy_nodes n
WHERE n.parent_id IS NULL
  AND n.sort_order = 0
  AND NOT EXISTS (SELECT 1 FROM taxonomy_nodes c WHERE c.parent_id = n.id)
  AND NOT EXISTS (SELECT 1 FROM question_taxonomy_links l WHERE l.node_id = n.id);

-- Track original source page per paper_item so clicking any question in PaperEditor jumps to its page.
ALTER TABLE paper_items ADD COLUMN IF NOT EXISTS source_page integer;

UPDATE paper_items pi
SET source_page = sub.page_index
FROM (
  SELECT sr.target_id, min(dp.page_index)::integer AS page_index
  FROM spatial_regions sr
  JOIN document_pages dp ON dp.id = sr.document_page_id
  WHERE dp.owner_type = 'paper'
  GROUP BY sr.target_id
) sub
WHERE pi.id = sub.target_id AND pi.source_page IS NULL;
