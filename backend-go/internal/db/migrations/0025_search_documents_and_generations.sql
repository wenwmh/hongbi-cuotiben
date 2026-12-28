LOCK TABLE users, questions, mistakes, paper_items IN SHARE ROW EXCLUSIVE MODE NOWAIT;

-- Shared lexical projection. Neither a rebuild nor a route switch writes the source.
CREATE TABLE IF NOT EXISTS search_documents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('questions','mistakes')),
  source_id text NOT NULL,
  part_key text NOT NULL DEFAULT '',
  source_rev bigint NOT NULL DEFAULT 1,
  builder_rev text NOT NULL,
  input_hash text NOT NULL,
  normalized_text text NOT NULL,
  fts_vector tsvector NOT NULL,
  math_keys text[] NOT NULL,
  diagram_text text NOT NULL,
  facets jsonb NOT NULL,
  UNIQUE (owner_id,kind,source_id,part_key)
);
CREATE INDEX IF NOT EXISTS search_documents_fts ON search_documents USING gin(fts_vector);
CREATE INDEX IF NOT EXISTS search_documents_math ON search_documents USING gin(math_keys);
CREATE INDEX IF NOT EXISTS search_documents_trgm ON search_documents USING gin(normalized_text gin_trgm_ops);

CREATE TABLE IF NOT EXISTS search_generations (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  corpus text NOT NULL CHECK(corpus IN ('questions','mistakes')),
  space text NOT NULL CHECK(space <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,corpus,id)
);
CREATE TABLE IF NOT EXISTS search_route_bindings (
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  corpus text NOT NULL CHECK(corpus IN ('questions','mistakes')),
  active_generation_id text,
  building_generation_id text,
  previous_generation_id text,
  PRIMARY KEY(owner_id,corpus),
  FOREIGN KEY(owner_id,corpus,active_generation_id) REFERENCES search_generations(owner_id,corpus,id),
  FOREIGN KEY(owner_id,corpus,building_generation_id) REFERENCES search_generations(owner_id,corpus,id),
  FOREIGN KEY(owner_id,corpus,previous_generation_id) REFERENCES search_generations(owner_id,corpus,id)
);
CREATE TABLE IF NOT EXISTS search_generation_entries (
  generation_id text NOT NULL REFERENCES search_generations ON DELETE CASCADE,
  document_id bigint NOT NULL REFERENCES search_documents ON DELETE CASCADE,
  input_hash text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','ready','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  next_retry timestamptz DEFAULT now(),
  indexed_at timestamptz,
  PRIMARY KEY(generation_id, document_id)
);
CREATE INDEX IF NOT EXISTS search_work ON search_generation_entries(next_retry) WHERE next_retry IS NOT NULL;
CREATE INDEX IF NOT EXISTS search_entry_doc ON search_generation_entries(document_id);
CREATE TABLE IF NOT EXISTS search_generation_embeddings (
  generation_id text NOT NULL,
  document_id bigint NOT NULL,
  input_hash text NOT NULL,
  embedding vector(1536) NOT NULL,
  PRIMARY KEY(generation_id,document_id),
  FOREIGN KEY(generation_id,document_id) REFERENCES search_generation_entries ON DELETE CASCADE
);

-- Only allowlisted problem fields enter the projection (including nested choices).
CREATE OR REPLACE FUNCTION search_choices(items jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT string_agg(item->>'contentLatex',' ' ORDER BY n)
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(items)='array' THEN items END)
    WITH ORDINALITY AS options(item,n)
$$;

-- Walk objects once in strict mode (lax paths also unwrap arrays). Only string
-- labels enter the document, never coordinates, object keys or serialized JSON.
CREATE OR REPLACE FUNCTION search_diagram(spec jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT string_agg(value #>> '{}', ' ' ORDER BY pos, field COLLATE "C", idx)
 FROM jsonb_path_query(spec, 'strict $.** ? (@.type() == "object")') WITH ORDINALITY AS nodes(obj,pos)
 CROSS JOIN LATERAL jsonb_each(obj) AS fields(field,content)
 CROSS JOIN LATERAL jsonb_array_elements(
   CASE WHEN jsonb_typeof(content)='array' THEN content ELSE jsonb_build_array(content) END
 ) WITH ORDINALITY AS labels(value,idx)
 WHERE field IN ('caption','title','label','labels','text','texts') AND jsonb_typeof(value)='string'
$$;

CREATE OR REPLACE VIEW search_sources AS
SELECT owner_id,'questions'::text AS kind,id AS source_id,
  concat_ws(' ',stem_latex, array_to_string(ARRAY(SELECT jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(options_json)='array' THEN options_json END)), ' '),
    search_choices(structured_options),
    (SELECT string_agg(concat_ws(' ',part->>'stemLatex',search_choices(part->'structuredOptions')),' ' ORDER BY n)
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(parts)='array' THEN parts END) WITH ORDINALITY AS p(part,n)),
    array_to_string(ARRAY(SELECT jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(knowledge_points)='array' THEN knowledge_points END)), ' ')) AS body,
  concat_ws(' ',figure_caption,search_diagram(diagram_spec)) AS diagram,
  jsonb_build_object('kind',kind,'subject',subject,'topics',knowledge_points,
    'figure',encode(sha256(convert_to(jsonb_build_array(figure_image_key,figure_svg,figure_tikz,
      jsonb_path_query_array(structured_options,'$.**.figureImageKey'),jsonb_path_query_array(parts,'$.**.figureImageKey'),
      jsonb_path_query_array(structured_options,'$.**.figureSvg'),jsonb_path_query_array(parts,'$.**.figureSvg'))::text,'UTF8')),'hex')) AS facets
FROM questions WHERE pool_status<>'incomplete'
UNION ALL
SELECT owner_id,'mistakes',id,stem_latex,'','{}'::jsonb FROM mistakes;

CREATE OR REPLACE FUNCTION search_normalize(raw text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT translate(regexp_replace(regexp_replace(raw,'([⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+)','^\1','g'),
    '([₀₁₂₃₄₅₆₇₈₉₋₊]+)','_\1','g'),'⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺₀₁₂₃₄₅₆₇₈₉₋₊−（），','0123456789-+0123456789-+-(),')
$$;

CREATE OR REPLACE FUNCTION search_terms(body text) RETURNS tsvector LANGUAGE sql IMMUTABLE AS $$
 WITH segments AS (SELECT m[1] AS word FROM regexp_matches(body,'([一-鿿]+|[a-zA-Z0-9]+)','g') m)
 SELECT to_tsvector('simple',coalesce(string_agg(term,' '),'')) FROM (
   SELECT left(word,128) AS term FROM segments
   UNION ALL SELECT substr(word,i,2) FROM segments,
     LATERAL generate_series(1,length(word)-1) i WHERE word ~ '^[一-鿿]'
 ) terms
$$;

CREATE OR REPLACE FUNCTION search_math(body text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
 SELECT ARRAY(SELECT left(regexp_replace(m[1],'\s','','g'),512)
   FROM regexp_matches(body,'(求最小值|求最大值|[a-zA-Z0-9_\\^+*/=<>≤≥(){}.[\]∈∞-]+(?:[ \t]*[-+*/=^<>≤≥∈][ \t]*[a-zA-Z0-9_\\^+*/=<>≤≥(){}.[\]∈∞-]+)*)','g') m)
$$;

CREATE OR REPLACE FUNCTION search_refresh(src search_sources) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  body text := left(search_normalize(concat_ws(' ',src.body,nullif(src.diagram,''))),32000);
  digest text := encode(sha256(convert_to(jsonb_build_array('math-v1',src.body,src.diagram,src.facets)::text,'UTF8')),'hex');
  doc bigint;
BEGIN
  INSERT INTO search_documents(owner_id,kind,source_id,builder_rev,input_hash,normalized_text,fts_vector,math_keys,diagram_text,facets)
  VALUES(src.owner_id,src.kind,src.source_id,'math-v1',digest,body,search_terms(body),search_math(body),src.diagram,src.facets)
  ON CONFLICT(owner_id,kind,source_id,part_key) DO UPDATE SET
    source_rev=search_documents.source_rev+1,builder_rev=excluded.builder_rev,input_hash=excluded.input_hash,
    normalized_text=excluded.normalized_text,fts_vector=excluded.fts_vector,math_keys=excluded.math_keys,
    diagram_text=excluded.diagram_text,facets=excluded.facets
  WHERE search_documents.input_hash<>excluded.input_hash
  RETURNING id INTO doc;
  IF doc IS NULL THEN RETURN; END IF;
  INSERT INTO search_generation_entries(generation_id,document_id,input_hash)
  SELECT unnest(array_remove(ARRAY[active_generation_id,building_generation_id,previous_generation_id],NULL)) AS gen,doc,digest
  FROM search_route_bindings WHERE owner_id=src.owner_id AND corpus=src.kind
  ON CONFLICT(generation_id,document_id) DO UPDATE SET input_hash=excluded.input_hash,
    state='pending',attempts=0,next_retry=now(),error_code=NULL,indexed_at=NULL;
END $$;

CREATE OR REPLACE FUNCTION search_source_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE src search_sources;
BEGIN
  IF TG_OP <> 'INSERT' AND (TG_OP='DELETE' OR (OLD.owner_id,OLD.id) IS DISTINCT FROM (NEW.owner_id,NEW.id)) THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(TG_TABLE_NAME||':'||OLD.owner_id,0));
    DELETE FROM search_documents WHERE owner_id=OLD.owner_id AND kind=TG_TABLE_NAME AND source_id=OLD.id;
  END IF;
  IF TG_OP='DELETE' THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(TG_TABLE_NAME||':'||NEW.owner_id,0));
  SELECT * INTO src FROM search_sources WHERE kind=TG_TABLE_NAME AND source_id=NEW.id AND owner_id=NEW.owner_id;
  IF FOUND THEN
    PERFORM search_refresh(src);
  ELSE
    DELETE FROM search_documents WHERE owner_id=NEW.owner_id AND kind=TG_TABLE_NAME AND source_id=NEW.id;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS search_question_change ON questions;
CREATE TRIGGER search_question_change AFTER INSERT OR DELETE OR UPDATE OF
  id,owner_id,pool_status,stem_latex,options_json,structured_options,parts,knowledge_points,kind,subject,
  figure_caption,diagram_spec,figure_svg,figure_tikz,figure_image_key ON questions
  FOR EACH ROW EXECUTE FUNCTION search_source_change();
DROP TRIGGER IF EXISTS search_mistake_change ON mistakes;
CREATE TRIGGER search_mistake_change AFTER INSERT OR DELETE OR UPDATE OF id,owner_id,stem_latex ON mistakes
  FOR EACH ROW EXECUTE FUNCTION search_source_change();

DO $$ BEGIN PERFORM search_refresh(src) FROM search_sources src; END $$;

-- One reversible change per slot. Deleting the slot clears its undo record.
CREATE TABLE IF NOT EXISTS paper_item_replacements (
  item_id text PRIMARY KEY REFERENCES paper_items ON DELETE CASCADE,
  token text UNIQUE NOT NULL,
  previous_question_id text NOT NULL,
  replacement_id text NOT NULL,
  replaced_at timestamptz NOT NULL,
  part_scores_override jsonb,
  rubric_override jsonb
);
