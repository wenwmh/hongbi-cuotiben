LOCK TABLE questions IN ACCESS EXCLUSIVE MODE NOWAIT;
ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS evidence_image_key text,
  ADD COLUMN IF NOT EXISTS panel_evidence jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS topic_ids jsonb NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS question_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  question_id text NOT NULL REFERENCES questions ON DELETE CASCADE,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(question_id,id)
);
CREATE TABLE IF NOT EXISTS question_figures (
  revision_id bigint NOT NULL,
  question_id text NOT NULL,
  panel text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('svg','illustration','evidence_crop')),
  image_key text,
  svg text,
  gate1 text NOT NULL DEFAULT 'pending',
  gate2 text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(revision_id,panel,kind),
  FOREIGN KEY(question_id,revision_id) REFERENCES question_revisions(question_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS question_figures_by_key ON question_figures(image_key) WHERE image_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS question_figures_history ON question_figures(question_id,revision_id);

CREATE OR REPLACE FUNCTION immutable_question_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND NOT EXISTS (SELECT FROM questions WHERE id=OLD.question_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'immutable question revision';
END $$;
CREATE OR REPLACE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON question_revisions
  FOR EACH ROW EXECUTE FUNCTION immutable_question_revision();

CREATE OR REPLACE FUNCTION math_panel(kind text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(lower(trim(kind)) IN ('geometry','function_plot','chart','circuit',
    'number_line','coordinate','solid_geometry','statistical_chart'),false)
$$;

-- Live writes already sanitize the SVG. For legacy rows require a passive SVG document.
CREATE OR REPLACE FUNCTION passive_svg(svg text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN octet_length(svg) BETWEEN 6 AND 100000 AND svg ~ '^\s*<svg[[:space:]/>]'
    AND svg ~ '<(path|circle|ellipse|line|polyline|polygon|rect|text)[[:space:]/>]'
    AND svg !~* '<!|<\s*(script|foreignObject|image|use|style|animate|set)|\s(on\w+|href|xlink:href)\s*=|javascript:|data:'
    THEN xml_is_well_formed_document(svg) ELSE false END
$$;

-- Stable panel identifiers survive option reordering. Paths are only used during this write.
CREATE OR REPLACE FUNCTION question_panels(q questions)
RETURNS TABLE(panel text, path text[], media jsonb, vector_only boolean) LANGUAGE sql STABLE AS $$
  WITH parents AS (
    SELECT 'stem' AS panel, ARRAY[]::text[] AS path,
      jsonb_build_object('figureSvg',q.figure_svg,'figureImageKey',q.figure_image_key,
        'structuredOptions',q.structured_options) AS media, math_panel(q.figure_kind) AS vector_only
    UNION ALL
    SELECT 'part/'||coalesce(p->>'id',n::text), ARRAY['parts',(n-1)::text], p,
      math_panel(q.figure_kind) OR math_panel(p->>'figureKind')
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q.parts)='array' THEN q.parts END) WITH ORDINALITY x(p,n)
  )
  SELECT * FROM parents
  UNION ALL
  SELECT panel||'/option/'||coalesce(o->>'key',n::text), path||ARRAY['structuredOptions',(n-1)::text], o, vector_only
  FROM parents CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(media->'structuredOptions')='array' THEN media->'structuredOptions' END
  ) WITH ORDINALITY x(o,n)
$$;

CREATE OR REPLACE FUNCTION separate_question_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  item record;
  body jsonb := jsonb_build_object('structuredOptions',NEW.structured_options,'parts',NEW.parts);
  crop text;
  previous_crops jsonb;
BEGIN
  -- Legacy ON CONFLICT statements copy only the old columns from EXCLUDED.
  -- Let their UPDATE trigger receive the original keys before splitting them.
  IF TG_OP='INSERT' AND EXISTS(SELECT FROM questions WHERE id=NEW.id) THEN RETURN NEW; END IF;
  -- Variants retain the source evidence for surviving vector panels only.
  IF TG_OP='INSERT' AND NEW.variant_of_id IS NOT NULL THEN
    SELECT panel_evidence || jsonb_build_object('stem',evidence_image_key) INTO previous_crops
      FROM questions WHERE id=NEW.variant_of_id AND owner_id=NEW.owner_id;
  ELSIF TG_OP='UPDATE' AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    SELECT jsonb_object_agg(panel,media->>'figureImageKey') INTO previous_crops FROM question_panels(OLD)
      WHERE vector_only AND nullif(media->>'figureImageKey','') IS NOT NULL;
  END IF;
  FOR item IN SELECT * FROM question_panels(NEW) WHERE vector_only AND passive_svg(media->>'figureSvg') LOOP
    crop := coalesce(nullif(item.media->>'figureImageKey',''),previous_crops->>item.panel);
    IF item.panel='stem' THEN
      IF TG_OP='UPDATE' AND crop IS NULL AND math_panel(OLD.figure_kind) THEN crop := OLD.figure_image_key; END IF;
      IF nullif(crop,'') IS NOT NULL AND (nullif(NEW.evidence_image_key,'') IS NULL
        OR TG_OP='UPDATE' AND EXISTS (SELECT FROM question_revisions WHERE question_id=NEW.id)) THEN
        NEW.evidence_image_key := crop;
        NEW.figure_image_key := NULL;
        NEW.figure_mode := 'svg';
      END IF;
    -- Nested crops on legacy partial writes are still untrusted. Only a new
    -- edition (insert, versioned edit/redraw or initial backfill) can retire them.
    ELSIF TG_OP='INSERT' OR NEW.updated_at IS DISTINCT FROM OLD.updated_at
      OR NOT EXISTS (SELECT FROM question_revisions WHERE question_id=NEW.id) THEN
      IF crop IS NOT NULL THEN
        NEW.panel_evidence := NEW.panel_evidence || jsonb_build_object(item.panel,crop);
        body := body #- (item.path || ARRAY['figureImageKey']);
      END IF;
    END IF;
  END LOOP;
  NEW.structured_options := body->'structuredOptions';
  NEW.parts := body->'parts';
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER separate_evidence BEFORE INSERT OR UPDATE OF
  figure_svg,figure_kind,figure_image_key,structured_options,parts ON questions
  FOR EACH ROW EXECUTE FUNCTION separate_question_evidence();

CREATE OR REPLACE FUNCTION append_question_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rev bigint;
  ignored text[] := ARRAY['embedding','embedding_space','usage_count','normalized_text','updated_at'];
  content jsonb := to_jsonb(NEW)-ignored;
BEGIN
  IF TG_OP='UPDATE' AND content=to_jsonb(OLD)-ignored AND NEW.updated_at=OLD.updated_at
    AND EXISTS(SELECT FROM question_revisions WHERE question_id=NEW.id) THEN RETURN NULL; END IF;
  INSERT INTO question_revisions(question_id,snapshot) VALUES(NEW.id,content) RETURNING id INTO rev;
  INSERT INTO question_figures(revision_id,question_id,panel,kind,image_key,svg,gate1,gate2)
  SELECT rev,NEW.id,panel,'svg',NULL,media->>'figureSvg',
    CASE WHEN passive_svg(media->>'figureSvg') THEN 'passed' ELSE 'pending' END,
    CASE WHEN panel='stem' AND (NEW.reviewed_svg_hash=md5(NEW.figure_svg)
      OR NEW.diagram_spec->>'renderer'='hb_draw' AND NEW.diagram_spec->>'gate2'='passed')
      THEN 'passed' ELSE 'pending' END
    FROM question_panels(NEW) WHERE nullif(media->>'figureSvg','') IS NOT NULL
  UNION ALL
  SELECT rev,NEW.id,panel,CASE WHEN vector_only THEN 'evidence_crop' ELSE 'illustration' END,
    media->>'figureImageKey',NULL,'pending','pending'
    FROM question_panels(NEW) WHERE nullif(media->>'figureImageKey','') IS NOT NULL
  UNION ALL
  SELECT rev,NEW.id,key,'evidence_crop',value,NULL,'pending','pending'
    FROM jsonb_each_text(NEW.panel_evidence || jsonb_build_object('stem',NEW.evidence_image_key))
    WHERE nullif(value,'') IS NOT NULL
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER record_question_revision AFTER INSERT OR UPDATE OF
  stem_latex,options_json,structured_options,option_layout,parts,answer_latex,analysis_latex,answer_source,
  figure_svg,figure_tikz,figure_image_key,figure_kind,figure_mode,figure_caption,diagram_spec,evidence_image_key,
  reviewed_svg_hash,knowledge_points,topic_ids,rubric,pool_status,subject,kind,default_max_score,difficulty,assessment_source
  ON questions FOR EACH ROW EXECUTE FUNCTION append_question_revision();

CREATE TABLE IF NOT EXISTS taxonomy_nodes (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  subject text NOT NULL DEFAULT '',
  parent_id text,
  name text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  UNIQUE(owner_id,subject,name),
  UNIQUE(owner_id,subject,id),
  FOREIGN KEY(owner_id,subject,parent_id) REFERENCES taxonomy_nodes(owner_id,subject,id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CHECK (parent_id IS DISTINCT FROM id)
);
CREATE TABLE IF NOT EXISTS question_taxonomy_links (
  question_id text NOT NULL REFERENCES questions ON DELETE CASCADE,
  node_id text NOT NULL REFERENCES taxonomy_nodes ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  is_primary boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  PRIMARY KEY(question_id,node_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS question_primary_topic ON question_taxonomy_links(question_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS taxonomy_children ON taxonomy_nodes(parent_id);
CREATE INDEX IF NOT EXISTS questions_topic_ids ON questions USING gin(topic_ids);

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
    INSERT INTO taxonomy_nodes(owner_id,subject,name)
      SELECT DISTINCT NEW.owner_id,NEW.subject,name FROM jsonb_array_elements_text(NEW.knowledge_points) t(name)
      WHERE name IS NOT NULL ORDER BY name ON CONFLICT DO NOTHING;
    SELECT coalesce(jsonb_agg(n.id ORDER BY pos),'[]') INTO NEW.topic_ids
      FROM jsonb_array_elements_text(NEW.knowledge_points) WITH ORDINALITY t(name,pos)
      JOIN taxonomy_nodes n ON n.owner_id=NEW.owner_id AND n.subject=NEW.subject AND n.name=t.name;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER question_topics_before BEFORE INSERT OR UPDATE OF owner_id,subject,knowledge_points,topic_ids
  ON questions FOR EACH ROW EXECUTE FUNCTION question_topics();

CREATE OR REPLACE FUNCTION question_topic_links() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM question_taxonomy_links WHERE question_id=NEW.id;
  INSERT INTO question_taxonomy_links(question_id,node_id,is_primary,sort_order)
    SELECT NEW.id,id,min(pos)=1,min(pos) FROM jsonb_array_elements_text(NEW.topic_ids) WITH ORDINALITY x(id,pos)
    GROUP BY id;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER question_topics_after AFTER INSERT OR UPDATE OF owner_id,subject,knowledge_points,topic_ids
  ON questions FOR EACH ROW WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION question_topic_links();

CREATE OR REPLACE FUNCTION sync_link_topics() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE qid text := coalesce(NEW.question_id,OLD.question_id);
BEGIN
  IF TG_OP='UPDATE' AND OLD.question_id<>NEW.question_id THEN RAISE EXCEPTION 'cannot move a topic link'; END IF;
  UPDATE questions SET topic_ids=coalesce((SELECT jsonb_agg(node_id ORDER BY is_primary DESC,sort_order,node_id)
    FROM question_taxonomy_links WHERE question_id=qid),'[]') WHERE id=qid;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER sync_link_topics_after AFTER INSERT OR UPDATE OR DELETE ON question_taxonomy_links
  FOR EACH ROW WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION sync_link_topics();

CREATE OR REPLACE FUNCTION taxonomy_rename() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM questions
    WHERE owner_id=NEW.owner_id AND subject=NEW.subject AND topic_ids ? NEW.id
    ORDER BY id COLLATE "C" FOR UPDATE;
  UPDATE questions SET knowledge_points=(
    SELECT jsonb_agg(CASE WHEN t.name=OLD.name THEN NEW.name ELSE t.name END ORDER BY pos)
    FROM jsonb_array_elements_text(knowledge_points) WITH ORDINALITY t(name,pos)
  ), updated_at=clock_timestamp()
  WHERE owner_id=NEW.owner_id AND subject=NEW.subject AND topic_ids ? NEW.id;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER taxonomy_name_change AFTER UPDATE OF name ON taxonomy_nodes
  FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name) EXECUTE FUNCTION taxonomy_rename();

CREATE OR REPLACE VIEW search_sources AS
SELECT owner_id,'questions'::text AS kind,id AS source_id,
  concat_ws(' ',stem_latex, nullif(analysis_latex,''), array_to_string(ARRAY(SELECT jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(options_json)='array' THEN options_json END)), ' '),
    search_choices(structured_options),
    (SELECT string_agg(concat_ws(' ',part->>'stemLatex',part->>'analysisLatex',search_choices(part->'structuredOptions')),' ' ORDER BY n)
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(parts)='array' THEN parts END) WITH ORDINALITY AS p(part,n)),
    array_to_string(ARRAY(SELECT jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(knowledge_points)='array' THEN knowledge_points END)), ' ')) AS body,
  concat_ws(' ',figure_caption,search_diagram(diagram_spec)) AS diagram,
  jsonb_build_object('kind',kind,'subject',subject,'topics',knowledge_points,'status',pool_status,'topicIds',topic_ids,
    'figure',encode(sha256(convert_to(jsonb_build_array(figure_image_key,figure_svg,figure_tikz,
      jsonb_path_query_array(structured_options,'$.**.figureImageKey'),jsonb_path_query_array(parts,'$.**.figureImageKey'),
      jsonb_path_query_array(structured_options,'$.**.figureSvg'),jsonb_path_query_array(parts,'$.**.figureSvg'))::text,'UTF8')),'hex')) AS facets
FROM questions WHERE pool_status<>'incomplete'
UNION ALL
SELECT owner_id,'mistakes',id,stem_latex,'','{}'::jsonb FROM mistakes;

CREATE OR REPLACE TRIGGER search_question_change AFTER INSERT OR DELETE OR UPDATE OF
  id,owner_id,pool_status,stem_latex,analysis_latex,options_json,structured_options,parts,knowledge_points,topic_ids,kind,subject,
  figure_caption,diagram_spec,figure_svg,figure_tikz,figure_image_key ON questions
  FOR EACH ROW EXECUTE FUNCTION search_source_change();

-- Seed the first immutable snapshot and links, and move existing vector crops
-- through the same BEFORE trigger used by extraction, redraw and teacher edits.
UPDATE questions SET knowledge_points=knowledge_points, figure_svg=figure_svg
  WHERE NOT EXISTS (SELECT FROM question_revisions r WHERE r.question_id=questions.id);

-- Keep option labels and part scores while dropping the original media payload.
CREATE OR REPLACE FUNCTION catalog_panels(items jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT coalesce(jsonb_agg(
    (item-ARRAY['figureSvg','figureTikz','diagramSpec','analysisLatex','answerLatex','rubric'])
    || jsonb_build_object('hasFigureSvg',passive_svg(item->>'figureSvg'))
    || CASE WHEN item ? 'structuredOptions' THEN jsonb_build_object('structuredOptions',
      (SELECT coalesce(jsonb_agg((opt-ARRAY['figureSvg','figureTikz','diagramSpec'])
        ||jsonb_build_object('hasFigureSvg',passive_svg(opt->>'figureSvg')) ORDER BY i),'[]')
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item->'structuredOptions')='array'
         THEN item->'structuredOptions' END) WITH ORDINALITY opts(opt,i)))
       ELSE '{}'::jsonb END ORDER BY n),'[]')
 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(items)='array' THEN items END) WITH ORDINALITY panels(item,n)
$$;
