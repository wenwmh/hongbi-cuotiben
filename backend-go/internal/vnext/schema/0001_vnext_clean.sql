-- PG16. Apply to an empty vNext database, never to the legacy application DB.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE FUNCTION reject_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;

CREATE TABLE tenants (
    tenant_id text PRIMARY KEY CHECK (btrim(tenant_id) <> ''),
    name text NOT NULL,
    taxonomy_version bigint NOT NULL DEFAULT 0
);

CREATE TABLE users (
    tenant_id text NOT NULL REFERENCES tenants ON DELETE RESTRICT,
    user_id text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin','teacher','student')),
    display_name text NOT NULL,
    disabled_at timestamptz,
    PRIMARY KEY (tenant_id, user_id)
);

-- A non-class source has its own authorization scope, never a shared NULL bucket.
CREATE TABLE authorization_scopes (
    tenant_id text NOT NULL,
    scope_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('class','offline')),
    owner_id text NOT NULL,
    PRIMARY KEY (tenant_id, scope_id),
    UNIQUE (tenant_id, scope_id, kind),
    FOREIGN KEY (tenant_id, owner_id) REFERENCES users ON DELETE RESTRICT
);

CREATE TABLE classes (
    tenant_id text NOT NULL,
    class_id text NOT NULL,
    kind text NOT NULL DEFAULT 'class' CHECK (kind = 'class'),
    name text NOT NULL,
    archived_at timestamptz,
    PRIMARY KEY (tenant_id, class_id),
    FOREIGN KEY (tenant_id, class_id, kind) REFERENCES authorization_scopes (tenant_id, scope_id, kind) ON DELETE RESTRICT
);

CREATE TABLE memberships (
    tenant_id text NOT NULL,
    class_id text NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL CHECK (role IN ('teacher','student')),
    valid_from timestamptz NOT NULL DEFAULT now(),
    valid_until timestamptz CHECK (valid_until > valid_from),
    member_version bigint NOT NULL DEFAULT 1 CHECK (member_version > 0),
    PRIMARY KEY (tenant_id, class_id, user_id, valid_from),
    FOREIGN KEY (tenant_id, class_id) REFERENCES classes (tenant_id, class_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, user_id) REFERENCES users ON DELETE RESTRICT,
    EXCLUDE USING gist (tenant_id WITH =, class_id WITH =, user_id WITH =,
                        tstzrange(valid_from, valid_until, '[)') WITH &&)
);
CREATE UNIQUE INDEX memberships_active ON memberships (tenant_id, class_id, user_id)
    WHERE valid_until IS NULL;

CREATE TABLE academic_terms (
    tenant_id text NOT NULL REFERENCES tenants ON DELETE RESTRICT,
    term_id text NOT NULL,
    calendar_id text NOT NULL,
    timezone text NOT NULL DEFAULT 'Asia/Shanghai',
    granularity text NOT NULL CHECK (granularity IN ('quarter','semester')),
    code text NOT NULL,
    starts_on date NOT NULL,
    ends_on date NOT NULL CHECK (ends_on > starts_on),
    is_current boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id, term_id),
    UNIQUE (tenant_id, calendar_id, granularity, code),
    EXCLUDE USING gist (tenant_id WITH =, calendar_id WITH =, granularity WITH =,
                        daterange(starts_on, ends_on, '[)') WITH &&)
);
CREATE UNIQUE INDEX academic_terms_current ON academic_terms (tenant_id, calendar_id, granularity)
    WHERE is_current;

CREATE TABLE taxonomy_nodes (
    tenant_id text NOT NULL REFERENCES tenants ON DELETE RESTRICT,
    node_id text NOT NULL,
    scope_type text NOT NULL CHECK (scope_type IN ('global','school','private')),
    scope_id text NOT NULL CHECK (btrim(scope_id) <> ''),
    subject text NOT NULL CHECK (btrim(subject) <> ''),
    dimension text NOT NULL CHECK (dimension IN ('knowledge_point','category','difficulty')),
    code text NOT NULL CHECK (code = lower(btrim(code)) AND code <> ''),
    name text NOT NULL,
    parent_id text,
    archived_at timestamptz,
    PRIMARY KEY (tenant_id, node_id),
    UNIQUE (tenant_id, node_id, subject, dimension),
    UNIQUE (tenant_id, scope_type, scope_id, subject, dimension, code),
    UNIQUE (tenant_id, scope_type, scope_id, subject, dimension, node_id),
    FOREIGN KEY (tenant_id, scope_type, scope_id, subject, dimension, parent_id)
        REFERENCES taxonomy_nodes (tenant_id, scope_type, scope_id, subject, dimension, node_id)
        ON DELETE RESTRICT
);
CREATE INDEX taxonomy_parent ON taxonomy_nodes (tenant_id, parent_id);

-- Serialize reparenting even when concurrent writers touch disjoint rows.
-- A real row update also makes a stale repeatable-read writer retry.
CREATE FUNCTION check_taxonomy_path() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE tenants SET taxonomy_version = taxonomy_version + 1 WHERE tenant_id = NEW.tenant_id;
    IF EXISTS (
        WITH RECURSIVE ancestors(id) AS (
            SELECT NEW.parent_id
            UNION
            SELECT n.parent_id FROM taxonomy_nodes n JOIN ancestors a ON n.node_id = a.id
            WHERE n.tenant_id = NEW.tenant_id
        )
        SELECT 1 FROM ancestors WHERE id = NEW.node_id
    ) THEN
        RAISE EXCEPTION 'taxonomy cycle' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER taxonomy_path AFTER INSERT OR UPDATE OF parent_id ON taxonomy_nodes
    FOR EACH ROW WHEN (NEW.parent_id IS NOT NULL) EXECUTE FUNCTION check_taxonomy_path();

CREATE TABLE questions (
    tenant_id text NOT NULL,
    question_id text NOT NULL,
    owner_id text NOT NULL,
    subject text NOT NULL CHECK (btrim(subject) <> ''),
    current_revision_id text,
    archived_at timestamptz,
    PRIMARY KEY (tenant_id, question_id),
    UNIQUE (tenant_id, question_id, subject),
    FOREIGN KEY (tenant_id, owner_id) REFERENCES users ON DELETE RESTRICT
);

CREATE TABLE question_revisions (
    tenant_id text NOT NULL,
    revision_id text NOT NULL,
    question_id text NOT NULL,
    subject text NOT NULL,
    revision_no integer NOT NULL CHECK (revision_no > 0),
    editor_id text NOT NULL,
    question_type text NOT NULL CHECK (btrim(question_type) <> ''),
    stem_latex text NOT NULL,
    answer_latex text,
    answer_source text,
    analysis_latex text,
    option_layout text NOT NULL DEFAULT 'auto' CHECK (option_layout IN ('auto','inline-4','grid-2','list')),
    option_media_mode text NOT NULL DEFAULT 'text_only'
        CHECK (option_media_mode IN ('text_only','per_option_figures','shared_stem_diagram')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, revision_id),
    UNIQUE (tenant_id, question_id, revision_no),
    UNIQUE (tenant_id, revision_id, subject),
    UNIQUE (tenant_id, question_id, revision_id),
    FOREIGN KEY (tenant_id, question_id, subject) REFERENCES questions (tenant_id, question_id, subject) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, editor_id) REFERENCES users ON DELETE RESTRICT
);
CREATE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON question_revisions
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE question_tags (
    tenant_id text NOT NULL,
    revision_id text NOT NULL,
    node_id text NOT NULL,
    subject text NOT NULL,
    dimension text NOT NULL,
    is_primary boolean NOT NULL DEFAULT false CHECK (NOT is_primary OR dimension = 'knowledge_point'),
    path_snapshot text[] NOT NULL CHECK (cardinality(path_snapshot) > 0),
    PRIMARY KEY (tenant_id, revision_id, node_id),
    FOREIGN KEY (tenant_id, revision_id, subject) REFERENCES question_revisions (tenant_id, revision_id, subject) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, node_id, subject, dimension) REFERENCES taxonomy_nodes (tenant_id, node_id, subject, dimension) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX one_primary_tag ON question_tags (tenant_id, revision_id) WHERE is_primary;
CREATE INDEX tags_node ON question_tags (tenant_id, node_id);

CREATE TABLE question_parts (
    tenant_id text NOT NULL,
    revision_id text NOT NULL,
    part_id text NOT NULL CHECK (btrim(part_id) <> ''),
    position integer NOT NULL CHECK (position > 0),
    stem_latex text NOT NULL,
    option_media_mode text NOT NULL DEFAULT 'text_only'
        CHECK (option_media_mode IN ('text_only','per_option_figures','shared_stem_diagram')),
    PRIMARY KEY (tenant_id, revision_id, part_id),
    UNIQUE (tenant_id, revision_id, position),
    FOREIGN KEY (tenant_id, revision_id) REFERENCES question_revisions (tenant_id, revision_id) ON DELETE RESTRICT
);

-- Empty owner_key denotes the stem. A generated key closes MATCH SIMPLE's NULL escape.
CREATE TABLE question_options (
    tenant_id text NOT NULL,
    revision_id text NOT NULL,
    part_id text,
    owner_key text GENERATED ALWAYS AS (coalesce(part_id, '')) STORED,
    option_key text NOT NULL CHECK (option_key ~ '^[A-H]$'),
    content_latex text NOT NULL,
    PRIMARY KEY (tenant_id, revision_id, owner_key, option_key),
    FOREIGN KEY (tenant_id, revision_id) REFERENCES question_revisions (tenant_id, revision_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, revision_id, part_id) REFERENCES question_parts (tenant_id, revision_id, part_id) ON DELETE RESTRICT
);

-- Immutable input objects and printed regions are separate from publishable assets.
CREATE TABLE evidence_units (
    tenant_id text NOT NULL,
    revision_id text NOT NULL,
    evidence_unit_id text NOT NULL,
    page_id text NOT NULL,
    region_id text NOT NULL,
    segment_no smallint NOT NULL CHECK (segment_no >= 0),
    bounds integer[] NOT NULL CHECK (
        array_ndims(bounds) = 1 AND array_lower(bounds, 1) = 1 AND cardinality(bounds) = 4
        AND array_position(bounds, NULL) IS NULL AND bounds[1] < bounds[3] AND bounds[2] < bounds[4]
    ),
    PRIMARY KEY (tenant_id, revision_id, evidence_unit_id),
    UNIQUE (tenant_id, revision_id, page_id, bounds),
    UNIQUE (tenant_id, revision_id, page_id, region_id, segment_no),
    FOREIGN KEY (tenant_id, revision_id) REFERENCES question_revisions (tenant_id, revision_id) ON DELETE RESTRICT,
    -- Zero represents the whole region. Its unbounded range overlaps every child.
    EXCLUDE USING gist (tenant_id WITH =, revision_id WITH =, page_id WITH =, region_id WITH =,
        int4range(nullif(segment_no,0), nullif(segment_no,0), '[]') WITH &&)
);

CREATE TABLE illustration_assets (
    tenant_id text NOT NULL,
    asset_key text NOT NULL CHECK (btrim(asset_key) <> ''),
    sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
    approved_by text NOT NULL,
    PRIMARY KEY (tenant_id, asset_key),
    FOREIGN KEY (tenant_id, approved_by) REFERENCES users ON DELETE RESTRICT
);
CREATE TRIGGER immutable_illustration BEFORE UPDATE OR DELETE ON illustration_assets
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE question_figures (
    tenant_id text NOT NULL,
    revision_id text NOT NULL,
    figure_id text NOT NULL,
    scope text NOT NULL CHECK (scope IN ('stem','part','option')),
    part_id text,
    owner_key text GENERATED ALWAYS AS (coalesce(part_id, '')) STORED,
    option_key text,
    panel_index smallint NOT NULL DEFAULT 1 CHECK (panel_index BETWEEN 1 AND 12),
    panel_label text NOT NULL DEFAULT '',
    figure_kind text NOT NULL CHECK (figure_kind IN ('geometry','function_plot','number_line',
        'coordinate','solid_geometry','circuit','statistical_chart','illustration')),
    carrier text NOT NULL CHECK (carrier IN ('svg','raster','pending')),
    svg_content text,
    raster_asset_key text,
    python_source text,
    evidence_unit_id text NOT NULL,
    provenance jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(provenance) = 'object'),
    PRIMARY KEY (tenant_id, revision_id, figure_id),
    UNIQUE (tenant_id, revision_id, evidence_unit_id),
    UNIQUE NULLS NOT DISTINCT (tenant_id, revision_id, scope, part_id, option_key, panel_index),
    FOREIGN KEY (tenant_id, revision_id) REFERENCES question_revisions (tenant_id, revision_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, revision_id, part_id) REFERENCES question_parts (tenant_id, revision_id, part_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, revision_id, owner_key, option_key) REFERENCES question_options (tenant_id, revision_id, owner_key, option_key) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, revision_id, evidence_unit_id) REFERENCES evidence_units (tenant_id, revision_id, evidence_unit_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, raster_asset_key) REFERENCES illustration_assets (tenant_id, asset_key) ON DELETE RESTRICT,
    CONSTRAINT figure_owner CHECK (
        (scope = 'stem' AND part_id IS NULL AND option_key IS NULL) OR
        (scope = 'part' AND part_id IS NOT NULL AND option_key IS NULL) OR
        (scope = 'option' AND option_key IS NOT NULL AND option_key ~ '^[A-H]$')
    ),
    CONSTRAINT figure_carrier CHECK (
        (carrier = 'svg' AND svg_content IS NOT NULL AND btrim(svg_content) <> '' AND raster_asset_key IS NULL) OR
        (carrier = 'raster' AND figure_kind = 'illustration' AND raster_asset_key IS NOT NULL AND svg_content IS NULL) OR
        (carrier = 'pending' AND svg_content IS NULL AND raster_asset_key IS NULL)
    )
);
CREATE UNIQUE INDEX unique_printed_caption ON question_figures
    (tenant_id, revision_id, regexp_replace(panel_label, '[()（）[:space:]]', '', 'g'))
    WHERE panel_label <> '' AND scope <> 'option';

-- Publication is append-only. All children use the same revision row lock as
-- publication, so an old paper cannot acquire another panel, tag or slot.
CREATE TABLE published_questions (
    tenant_id text NOT NULL,
    question_id text NOT NULL,
    revision_id text NOT NULL,
    published_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, revision_id),
    UNIQUE (tenant_id, question_id, revision_id),
    FOREIGN KEY (tenant_id, question_id, revision_id) REFERENCES question_revisions (tenant_id, question_id, revision_id) ON DELETE RESTRICT
);
ALTER TABLE questions ADD FOREIGN KEY (tenant_id, question_id, current_revision_id)
    REFERENCES published_questions (tenant_id, question_id, revision_id) ON DELETE RESTRICT;

CREATE FUNCTION guard_question_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'immutable question content' USING ERRCODE = '23514';
    END IF;
    PERFORM 1 FROM question_revisions WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id FOR UPDATE;
    IF EXISTS (SELECT FROM published_questions WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id) THEN
        RAISE EXCEPTION 'published question' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER freeze_tags BEFORE INSERT OR UPDATE OR DELETE ON question_tags
    FOR EACH ROW EXECUTE FUNCTION guard_question_content();
CREATE TRIGGER freeze_parts BEFORE INSERT OR UPDATE OR DELETE ON question_parts
    FOR EACH ROW EXECUTE FUNCTION guard_question_content();
CREATE TRIGGER freeze_options BEFORE INSERT OR UPDATE OR DELETE ON question_options
    FOR EACH ROW EXECUTE FUNCTION guard_question_content();
CREATE TRIGGER freeze_evidence BEFORE INSERT OR UPDATE OR DELETE ON evidence_units
    FOR EACH ROW EXECUTE FUNCTION guard_question_content();
CREATE TRIGGER freeze_figures BEFORE INSERT OR UPDATE OR DELETE ON question_figures
    FOR EACH ROW EXECUTE FUNCTION guard_question_content();

CREATE FUNCTION validate_question() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM question_revisions WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id FOR UPDATE;
    IF NOT EXISTS (SELECT FROM question_revisions WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id
                      AND btrim(answer_source) <> '')
       OR EXISTS (SELECT FROM question_figures WHERE tenant_id = NEW.tenant_id
               AND revision_id = NEW.revision_id AND carrier = 'pending')
       OR EXISTS (SELECT FROM question_figures WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id
                  GROUP BY scope, owner_key, option_key HAVING max(panel_index) <> count(*))
       OR NOT EXISTS (SELECT FROM question_tags WHERE tenant_id = NEW.tenant_id
                      AND revision_id = NEW.revision_id AND is_primary)
       OR EXISTS (
        WITH owners AS (
            SELECT '' AS owner_key, option_media_mode FROM question_revisions
            WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id
            UNION ALL
            SELECT part_id, option_media_mode FROM question_parts
            WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id
        ), panels AS (
            SELECT * FROM question_figures WHERE tenant_id = NEW.tenant_id AND revision_id = NEW.revision_id
        )
        SELECT FROM owners o
        WHERE (o.option_media_mode = 'per_option_figures') <>
              EXISTS (SELECT FROM panels p WHERE p.owner_key = o.owner_key AND p.scope = 'option')
           OR (o.option_media_mode = 'shared_stem_diagram' AND NOT EXISTS
              (SELECT FROM panels p WHERE p.owner_key IN ('', o.owner_key) AND p.scope <> 'option'))
           OR EXISTS (
              SELECT FROM question_options q WHERE q.tenant_id = NEW.tenant_id AND q.revision_id = NEW.revision_id
              AND q.owner_key = o.owner_key AND btrim(q.content_latex) = '' AND NOT EXISTS
                  (SELECT FROM panels p WHERE p.owner_key = o.owner_key AND p.option_key = q.option_key)
           )
       ) THEN
        RAISE EXCEPTION 'incomplete question or conflicting option media' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER validate_publication BEFORE INSERT ON published_questions
    FOR EACH ROW EXECUTE FUNCTION validate_question();
CREATE TRIGGER permanent_publication BEFORE UPDATE OR DELETE ON published_questions
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE papers (
    tenant_id text NOT NULL,
    paper_id text NOT NULL,
    owner_id text NOT NULL,
    current_revision_id text,
    archived_at timestamptz,
    PRIMARY KEY (tenant_id, paper_id),
    FOREIGN KEY (tenant_id, owner_id) REFERENCES users ON DELETE RESTRICT
);
CREATE TABLE paper_revisions (
    tenant_id text NOT NULL,
    paper_revision_id text NOT NULL,
    paper_id text NOT NULL,
    revision_no integer NOT NULL CHECK (revision_no > 0),
    title text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, paper_revision_id),
    UNIQUE (tenant_id, paper_id, revision_no),
    UNIQUE (tenant_id, paper_id, paper_revision_id),
    FOREIGN KEY (tenant_id, paper_id) REFERENCES papers (tenant_id, paper_id) ON DELETE RESTRICT
);
CREATE TRIGGER immutable_paper_revision BEFORE UPDATE OR DELETE ON paper_revisions
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE paper_items (
    tenant_id text NOT NULL,
    paper_revision_id text NOT NULL,
    paper_item_id text NOT NULL,
    order_index integer NOT NULL CHECK (order_index > 0),
    section_title text NOT NULL DEFAULT '',
    display_no text NOT NULL DEFAULT '',
    revision_id text NOT NULL,
    max_units integer CHECK (max_units >= 0),
    score_source text NOT NULL DEFAULT 'unknown' CHECK (score_source IN ('printed','official','teacher_policy','unknown')),
    CHECK ((score_source = 'unknown') = (max_units IS NULL)),
    PRIMARY KEY (tenant_id, paper_revision_id, paper_item_id),
    UNIQUE (tenant_id, paper_revision_id, order_index),
    UNIQUE (tenant_id, paper_revision_id, paper_item_id, revision_id),
    FOREIGN KEY (tenant_id, paper_revision_id) REFERENCES paper_revisions (tenant_id, paper_revision_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, revision_id) REFERENCES published_questions (tenant_id, revision_id) ON DELETE RESTRICT
);
CREATE INDEX paper_item_revision ON paper_items (tenant_id, revision_id);
CREATE TRIGGER immutable_paper_item BEFORE UPDATE OR DELETE ON paper_items
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE published_papers (
    tenant_id text NOT NULL,
    paper_id text NOT NULL,
    paper_revision_id text NOT NULL,
    PRIMARY KEY (tenant_id, paper_revision_id),
    UNIQUE (tenant_id, paper_id, paper_revision_id),
    FOREIGN KEY (tenant_id, paper_id, paper_revision_id) REFERENCES paper_revisions (tenant_id, paper_id, paper_revision_id) ON DELETE RESTRICT
);
ALTER TABLE papers ADD FOREIGN KEY (tenant_id, paper_id, current_revision_id)
    REFERENCES published_papers (tenant_id, paper_id, paper_revision_id) ON DELETE RESTRICT;
CREATE FUNCTION guard_paper_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM paper_revisions WHERE tenant_id = NEW.tenant_id AND paper_revision_id = NEW.paper_revision_id FOR UPDATE;
    IF EXISTS (SELECT FROM published_papers WHERE tenant_id = NEW.tenant_id AND paper_revision_id = NEW.paper_revision_id) THEN
        RAISE EXCEPTION 'published paper' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER freeze_slots BEFORE INSERT ON paper_items FOR EACH ROW EXECUTE FUNCTION guard_paper_content();
CREATE TRIGGER freeze_paper BEFORE INSERT ON published_papers FOR EACH ROW EXECUTE FUNCTION guard_paper_content();
CREATE TRIGGER permanent_paper BEFORE UPDATE OR DELETE ON published_papers
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE assessments (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    owner_id text NOT NULL,
    authorization_scope_id text NOT NULL,
    scope_kind text NOT NULL,
    class_id text,
    term_id text NOT NULL,
    category text NOT NULL CHECK (category IN ('homework','exit_ticket','midterm','final','drill')),
    delivery_mode text NOT NULL CHECK (delivery_mode IN ('online_submit','teacher_upload')),
    binding_mode text NOT NULL CHECK (binding_mode IN ('bound_paper','free')),
    paper_revision_id text,
    scoring_mode text NOT NULL CHECK (scoring_mode IN ('points','mastery_only')),
    collection_state text NOT NULL DEFAULT 'draft'
        CHECK (collection_state IN ('draft','open','sealed','reopened','archived')),
    show_answers boolean NOT NULL DEFAULT false,
    input_revision bigint NOT NULL DEFAULT 1 CHECK (input_revision > 0),
    report_state text NOT NULL DEFAULT 'dirty' CHECK (report_state IN ('dirty','building','ready','failed')),
    CHECK ((scope_kind = 'class' AND class_id IS NOT NULL AND class_id = authorization_scope_id)
        OR (scope_kind = 'offline' AND class_id IS NULL AND delivery_mode = 'teacher_upload')),
    CHECK ((binding_mode = 'bound_paper') = (paper_revision_id IS NOT NULL)),
    PRIMARY KEY (tenant_id, assessment_id),
    UNIQUE (tenant_id, assessment_id, binding_mode),
    UNIQUE (tenant_id, assessment_id, paper_revision_id),
    UNIQUE (tenant_id, assessment_id, scoring_mode),
    UNIQUE (tenant_id, assessment_id, authorization_scope_id, term_id),
    FOREIGN KEY (tenant_id, owner_id) REFERENCES users ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, authorization_scope_id, scope_kind) REFERENCES authorization_scopes (tenant_id, scope_id, kind) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, class_id) REFERENCES classes (tenant_id, class_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, term_id) REFERENCES academic_terms (tenant_id, term_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, paper_revision_id) REFERENCES published_papers (tenant_id, paper_revision_id) ON DELETE RESTRICT
);
CREATE INDEX assessments_paper ON assessments (tenant_id, paper_revision_id);
CREATE INDEX assessments_term ON assessments (tenant_id, term_id);
CREATE INDEX assessments_class ON assessments (tenant_id, class_id);
CREATE TRIGGER stable_assessment BEFORE UPDATE OF tenant_id, assessment_id, authorization_scope_id,
    scope_kind, class_id, term_id, category, delivery_mode, binding_mode, paper_revision_id, scoring_mode ON assessments
    FOR EACH ROW WHEN (OLD.collection_state <> 'draft') EXECUTE FUNCTION reject_history_change();

CREATE TABLE report_snapshots (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    input_revision bigint NOT NULL CHECK (input_revision > 0),
    report_kind text NOT NULL,
    body jsonb NOT NULL,
    PRIMARY KEY (tenant_id, assessment_id, input_revision, report_kind),
    FOREIGN KEY (tenant_id, assessment_id) REFERENCES assessments (tenant_id, assessment_id) ON DELETE RESTRICT
);
CREATE TRIGGER immutable_report BEFORE UPDATE OR DELETE ON report_snapshots
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

-- A free item is local to this assessment. Its ID is tenant-unique for the ledger.
CREATE TABLE free_items (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    free_item_id text NOT NULL,
    binding_mode text NOT NULL DEFAULT 'free' CHECK (binding_mode = 'free'),
    stem_latex text NOT NULL,
    evidence_page_id text,
    PRIMARY KEY (tenant_id, free_item_id),
    UNIQUE (tenant_id, assessment_id, free_item_id),
    FOREIGN KEY (tenant_id, assessment_id, binding_mode) REFERENCES assessments (tenant_id, assessment_id, binding_mode) ON DELETE RESTRICT
);
CREATE TRIGGER immutable_free_item BEFORE UPDATE OR DELETE ON free_items
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE assessment_items (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    assessment_item_id text NOT NULL,
    order_index integer NOT NULL CHECK (order_index > 0),
    binding_mode text NOT NULL,
    paper_revision_id text,
    paper_item_id text,
    revision_id text,
    free_item_id text,
    learning_item_id text GENERATED ALWAYS AS
        (coalesce('revision:' || revision_id, 'free:' || free_item_id)) STORED,
    CHECK ((binding_mode = 'free' AND free_item_id IS NOT NULL AND paper_item_id IS NULL
             AND paper_revision_id IS NULL AND revision_id IS NULL)
        OR (binding_mode = 'bound_paper' AND free_item_id IS NULL AND paper_item_id IS NOT NULL
             AND paper_revision_id IS NOT NULL AND revision_id IS NOT NULL)),
    PRIMARY KEY (tenant_id, assessment_id, assessment_item_id),
    UNIQUE (tenant_id, assessment_id, order_index),
    UNIQUE (tenant_id, assessment_id, paper_item_id),
    UNIQUE (tenant_id, assessment_id, free_item_id),
    UNIQUE (tenant_id, assessment_id, assessment_item_id, learning_item_id),
    FOREIGN KEY (tenant_id, assessment_id, binding_mode) REFERENCES assessments (tenant_id, assessment_id, binding_mode) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, paper_revision_id) REFERENCES assessments (tenant_id, assessment_id, paper_revision_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, paper_revision_id, paper_item_id, revision_id) REFERENCES paper_items (tenant_id, paper_revision_id, paper_item_id, revision_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, free_item_id) REFERENCES free_items (tenant_id, assessment_id, free_item_id) ON DELETE RESTRICT
);
CREATE TRIGGER immutable_item BEFORE UPDATE OR DELETE ON assessment_items
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE scoring_leaves (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    assessment_item_id text NOT NULL,
    scoring_leaf_id text NOT NULL,
    scoring_mode text NOT NULL,
    standard_revision integer NOT NULL CHECK (standard_revision > 0),
    standard text NOT NULL,
    max_units integer CHECK (max_units >= 0),
    score_source text NOT NULL CHECK (score_source IN ('unknown','printed','official','teacher_policy')),
    CHECK ((max_units IS NULL) = (score_source = 'unknown')),
    CHECK (scoring_mode = 'points' OR max_units IS NULL),
    PRIMARY KEY (tenant_id, assessment_id, scoring_leaf_id),
    UNIQUE (tenant_id, assessment_id, assessment_item_id, scoring_leaf_id),
    FOREIGN KEY (tenant_id, assessment_id, assessment_item_id) REFERENCES assessment_items (tenant_id, assessment_id, assessment_item_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, scoring_mode) REFERENCES assessments (tenant_id, assessment_id, scoring_mode) ON DELETE RESTRICT
);
CREATE TRIGGER immutable_leaf BEFORE UPDATE OR DELETE ON scoring_leaves
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE assessment_participants (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    participant_id text NOT NULL,
    label text NOT NULL,
    student_id text,
    retired_at timestamptz,
    current_attempt_id text,
    current_return_no integer,
    PRIMARY KEY (tenant_id, assessment_id, participant_id),
    FOREIGN KEY (tenant_id, assessment_id) REFERENCES assessments (tenant_id, assessment_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, student_id) REFERENCES users ON DELETE RESTRICT
);
CREATE UNIQUE INDEX active_student ON assessment_participants (tenant_id, assessment_id, student_id)
    WHERE student_id IS NOT NULL AND retired_at IS NULL;

CREATE TABLE submissions (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    participant_id text NOT NULL,
    attempt_id text NOT NULL,
    attempt_no integer NOT NULL CHECK (attempt_no > 0),
    lifecycle_state text NOT NULL DEFAULT 'staged' CHECK (lifecycle_state IN
        ('staged','blocked','queued','grading','verifying','awaiting_decision','graded','failed','superseded')),
    run_id text NOT NULL,
    page_set_revision integer NOT NULL DEFAULT 1 CHECK (page_set_revision > 0),
    submitted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, assessment_id, attempt_id),
    UNIQUE (tenant_id, assessment_id, participant_id, attempt_no),
    UNIQUE (tenant_id, assessment_id, participant_id, attempt_id),
    FOREIGN KEY (tenant_id, assessment_id, participant_id) REFERENCES assessment_participants (tenant_id, assessment_id, participant_id) ON DELETE RESTRICT
);
ALTER TABLE assessment_participants ADD FOREIGN KEY (tenant_id, assessment_id, participant_id, current_attempt_id)
    REFERENCES submissions (tenant_id, assessment_id, participant_id, attempt_id) ON DELETE RESTRICT;
CREATE TRIGGER stable_attempt BEFORE DELETE OR UPDATE OF tenant_id, assessment_id, participant_id,
    attempt_id, attempt_no, submitted_at ON submissions FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE document_pages (
    tenant_id text NOT NULL REFERENCES tenants ON DELETE RESTRICT,
    page_id text NOT NULL,
    assessment_id text,
    attempt_id text,
    file_id text NOT NULL,
    file_page integer NOT NULL CHECK (file_page > 0),
    original_sha256 bytea NOT NULL CHECK (octet_length(original_sha256) = 32),
    page_sha256 bytea NOT NULL CHECK (octet_length(page_sha256) = 32),
    algorithm_version text NOT NULL,
    width_px integer NOT NULL CHECK (width_px > 0),
    height_px integer NOT NULL CHECK (height_px > 0),
    rotation_applied smallint NOT NULL DEFAULT 0 CHECK (rotation_applied IN (0,90,180,270)),
    -- Row-major 3x3 source pixel -> view pixel homography, origin top left.
    transform double precision[] NOT NULL DEFAULT ARRAY[1,0,0,0,1,0,0,0,1]
        CHECK (array_ndims(transform) = 1 AND cardinality(transform) = 9 AND array_position(transform,NULL) IS NULL),
    logical_order integer NOT NULL CHECK (logical_order > 0),
    CHECK ((assessment_id IS NULL) = (attempt_id IS NULL)),
    PRIMARY KEY (tenant_id, page_id),
    UNIQUE (tenant_id, assessment_id, page_id),
    UNIQUE (tenant_id, assessment_id, attempt_id, file_id, file_page),
    UNIQUE (tenant_id, assessment_id, attempt_id, logical_order) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (tenant_id, assessment_id, attempt_id) REFERENCES submissions (tenant_id, assessment_id, attempt_id) ON DELETE RESTRICT
);
CREATE INDEX original_duplicates ON document_pages (tenant_id, assessment_id, original_sha256);
CREATE INDEX page_duplicates ON document_pages (tenant_id, assessment_id, algorithm_version, page_sha256);
CREATE TRIGGER stable_source BEFORE DELETE OR UPDATE OF tenant_id, page_id, assessment_id, attempt_id,
    file_id, file_page, original_sha256, page_sha256, algorithm_version, width_px, height_px,
    rotation_applied, transform ON document_pages FOR EACH ROW EXECUTE FUNCTION reject_history_change();
ALTER TABLE evidence_units ADD FOREIGN KEY (tenant_id, page_id) REFERENCES document_pages (tenant_id, page_id) ON DELETE RESTRICT;
ALTER TABLE free_items ADD FOREIGN KEY (tenant_id, assessment_id, evidence_page_id)
    REFERENCES document_pages (tenant_id, assessment_id, page_id) ON DELETE RESTRICT;

-- One current result per attempt and leaf. Events are the permanent version
-- history, including the initial value and the result of every compensation.
CREATE TABLE question_results (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    result_id text NOT NULL,
    attempt_id text NOT NULL,
    assessment_item_id text NOT NULL,
    scoring_leaf_id text NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    outcome text NOT NULL CHECK (outcome IN ('ungraded','correct','partial','wrong','blank','unreadable','missing','exempt')),
    max_units integer CHECK (max_units >= 0),
    earned_units integer CHECK (earned_units IS NULL OR
        (max_units IS NOT NULL AND earned_units BETWEEN 0 AND max_units
         AND outcome IN ('correct','partial','wrong','blank'))),
    teacher_locked boolean NOT NULL DEFAULT false,
    evidence_revision integer NOT NULL CHECK (evidence_revision > 0),
    action text NOT NULL CHECK (action IN ('worker','teacher','undo','unlock')),
    actor_id text NOT NULL,
    request_id text NOT NULL,
    reason text NOT NULL,
    undo_version integer,
    CHECK (earned_units IS NULL OR
        (outcome = 'correct' AND earned_units = max_units) OR
        (outcome = 'partial' AND earned_units > 0 AND earned_units < max_units) OR
        (outcome IN ('wrong','blank') AND earned_units = 0)),
    CHECK ((action = 'undo') = (undo_version IS NOT NULL)),
    PRIMARY KEY (tenant_id, assessment_id, result_id),
    UNIQUE (tenant_id, assessment_id, attempt_id, scoring_leaf_id),
    UNIQUE (tenant_id, assessment_id, attempt_id, assessment_item_id, result_id),
    FOREIGN KEY (tenant_id, assessment_id, attempt_id) REFERENCES submissions (tenant_id, assessment_id, attempt_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, assessment_item_id, scoring_leaf_id) REFERENCES scoring_leaves (tenant_id, assessment_id, assessment_item_id, scoring_leaf_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_id) REFERENCES users ON DELETE RESTRICT
);
CREATE TABLE result_events (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    result_id text NOT NULL,
    version integer NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    reason text NOT NULL,
    request_id text NOT NULL,
    standard_revision integer NOT NULL,
    evidence_revision integer NOT NULL,
    outcome text NOT NULL,
    max_units integer,
    earned_units integer,
    teacher_locked boolean NOT NULL,
    undo_version integer,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, assessment_id, result_id, version),
    UNIQUE (tenant_id, assessment_id, result_id, request_id),
    FOREIGN KEY (tenant_id, assessment_id, result_id) REFERENCES question_results (tenant_id, assessment_id, result_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, result_id, undo_version) REFERENCES result_events (tenant_id, assessment_id, result_id, version) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, actor_id) REFERENCES users ON DELETE RESTRICT
);
CREATE TRIGGER permanent_event BEFORE UPDATE OR DELETE ON result_events
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE FUNCTION record_result() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    leaf scoring_leaves%ROWTYPE;
BEGIN
    SELECT * INTO STRICT leaf FROM scoring_leaves WHERE tenant_id = NEW.tenant_id
        AND assessment_id = NEW.assessment_id AND scoring_leaf_id = NEW.scoring_leaf_id;
    IF (NEW.action <> 'worker' AND NOT EXISTS (
            SELECT FROM users WHERE tenant_id = NEW.tenant_id AND user_id = NEW.actor_id
                AND role IN ('teacher','admin') AND disabled_at IS NULL
       )) OR NEW.max_units IS DISTINCT FROM leaf.max_units OR NEW.version <> coalesce(OLD.version, 0) + 1
       OR (NEW.action = 'worker' AND (OLD.teacher_locked OR NEW.teacher_locked))
       OR (NEW.action = 'teacher' AND NOT NEW.teacher_locked)
       OR (NEW.action = 'unlock' AND (OLD.version IS NULL OR NOT OLD.teacher_locked OR NEW.teacher_locked
            OR (NEW.outcome, NEW.earned_units) IS DISTINCT FROM (OLD.outcome, OLD.earned_units)))
       OR (NEW.action = 'undo' AND (NEW.undo_version IS DISTINCT FROM OLD.version OR NOT EXISTS (
           SELECT FROM result_events e WHERE e.tenant_id = NEW.tenant_id AND e.assessment_id = NEW.assessment_id
             AND e.result_id = NEW.result_id AND e.version = NEW.undo_version - 1
             AND (e.outcome, e.earned_units, e.teacher_locked, e.evidence_revision)
                 IS NOT DISTINCT FROM (NEW.outcome, NEW.earned_units, NEW.teacher_locked, NEW.evidence_revision)
       ))) THEN
        RAISE EXCEPTION 'invalid score, lock or version' USING ERRCODE = '23514';
    END IF;
    INSERT INTO result_events (tenant_id, assessment_id, result_id, version, actor_id, action, reason,
        request_id, standard_revision, evidence_revision, outcome, max_units, earned_units, teacher_locked, undo_version)
    VALUES (NEW.tenant_id, NEW.assessment_id, NEW.result_id, NEW.version, NEW.actor_id, NEW.action, NEW.reason,
        NEW.request_id, leaf.standard_revision, NEW.evidence_revision, NEW.outcome, NEW.max_units,
        NEW.earned_units, NEW.teacher_locked, NEW.undo_version);
    RETURN NEW;
END $$;
CREATE INDEX results_leaf ON question_results (tenant_id, assessment_id, scoring_leaf_id);
CREATE TRIGGER stable_result BEFORE UPDATE OF tenant_id, assessment_id, result_id, attempt_id,
    assessment_item_id, scoring_leaf_id ON question_results FOR EACH ROW EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER result_history AFTER INSERT OR UPDATE ON question_results
    FOR EACH ROW EXECUTE FUNCTION record_result();

CREATE TABLE decision_cards (
    tenant_id text NOT NULL,
    card_id text NOT NULL,
    domain text NOT NULL CHECK (domain IN ('extract_figure','ingest_identity','review_result','scoring_standard')),
    assessment_id text,
    participant_id text,
    revision_id text,
    figure_id text,
    result_id text,
    scoring_leaf_id text,
    run_id text NOT NULL,
    expected_version integer NOT NULL CHECK (expected_version > 0),
    dedup_key text NOT NULL CHECK (btrim(dedup_key) <> ''),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','resolved','superseded','deferred')),
    option_key text,
    request_id text,
    decided_by text,
    PRIMARY KEY (tenant_id, card_id),
    UNIQUE (tenant_id, decided_by, request_id),
    CHECK (num_nonnulls(participant_id, figure_id, result_id, scoring_leaf_id) = 1),
    CHECK ((domain = 'extract_figure') = (revision_id IS NOT NULL)),
    CHECK ((domain = 'extract_figure') = (assessment_id IS NULL)),
    CHECK ((domain = 'extract_figure' AND figure_id IS NOT NULL) OR
           (domain = 'ingest_identity' AND participant_id IS NOT NULL) OR
           (domain = 'review_result' AND result_id IS NOT NULL) OR
           (domain = 'scoring_standard' AND scoring_leaf_id IS NOT NULL)),
    CHECK ((state IN ('pending','superseded') AND num_nonnulls(option_key, request_id, decided_by) = 0)
        OR (state = 'superseded' AND option_key IS NOT NULL AND option_key = 'defer' AND request_id IS NOT NULL AND decided_by IS NOT NULL)
        OR (state IN ('resolved','deferred') AND num_nonnulls(option_key, request_id, decided_by) = 3
            AND ((state = 'deferred' AND option_key = 'defer') OR (state = 'resolved' AND (
                (domain = 'extract_figure' AND option_key IN ('approve_svg','redraw','upload_svg')) OR
                (domain = 'ingest_identity' AND option_key IN ('bind','keep_anonymous')) OR
                (domain = 'review_result' AND option_key IN ('confirm','request_evidence','manual_review')) OR
                (domain = 'scoring_standard' AND option_key IN ('confirm','request_evidence'))))))),
    FOREIGN KEY (tenant_id, revision_id, figure_id) REFERENCES question_figures (tenant_id, revision_id, figure_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, participant_id) REFERENCES assessment_participants (tenant_id, assessment_id, participant_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, result_id) REFERENCES question_results (tenant_id, assessment_id, result_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, scoring_leaf_id) REFERENCES scoring_leaves (tenant_id, assessment_id, scoring_leaf_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, decided_by) REFERENCES users ON DELETE RESTRICT
);
CREATE UNIQUE INDEX one_active_card ON decision_cards (tenant_id, domain, dedup_key)
    WHERE state IN ('pending','deferred');
CREATE INDEX assessment_cards ON decision_cards (tenant_id, assessment_id, state);
CREATE TRIGGER card_audit BEFORE DELETE OR UPDATE OF tenant_id, card_id, domain, assessment_id, participant_id,
    revision_id, figure_id, result_id, scoring_leaf_id, run_id, expected_version, dedup_key ON decision_cards
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER deferred_card BEFORE UPDATE ON decision_cards
    FOR EACH ROW WHEN (OLD.state = 'deferred' AND (NEW.state <> 'superseded'
        OR OLD.option_key IS DISTINCT FROM NEW.option_key
        OR OLD.request_id IS DISTINCT FROM NEW.request_id
        OR OLD.decided_by IS DISTINCT FROM NEW.decided_by)) EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER closed_card BEFORE UPDATE ON decision_cards
    FOR EACH ROW WHEN (OLD.state IN ('resolved','superseded')) EXECUTE FUNCTION reject_history_change();

CREATE TABLE participant_returns (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    participant_id text NOT NULL,
    return_no integer NOT NULL CHECK (return_no > 0),
    attempt_id text NOT NULL,
    student_id text NOT NULL,
    input_revision bigint NOT NULL CHECK (input_revision > 0),
    returned_at timestamptz NOT NULL DEFAULT now(),
    withdrawn_at timestamptz CHECK (withdrawn_at >= returned_at),
    PRIMARY KEY (tenant_id, assessment_id, participant_id, return_no),
    UNIQUE (tenant_id, assessment_id, participant_id, return_no, attempt_id, student_id),
    FOREIGN KEY (tenant_id, assessment_id, participant_id, attempt_id) REFERENCES submissions (tenant_id, assessment_id, participant_id, attempt_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, student_id) REFERENCES users ON DELETE RESTRICT
);
ALTER TABLE assessment_participants ADD FOREIGN KEY (tenant_id, assessment_id, participant_id, current_return_no)
    REFERENCES participant_returns (tenant_id, assessment_id, participant_id, return_no) ON DELETE RESTRICT;
CREATE TRIGGER stable_return BEFORE DELETE OR UPDATE OF tenant_id, assessment_id, participant_id,
    return_no, attempt_id, student_id, input_revision, returned_at ON participant_returns
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

-- Freeze the exact working versions independently of subsequent teacher edits.
CREATE TABLE returned_results (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    participant_id text NOT NULL,
    return_no integer NOT NULL,
    result_id text NOT NULL,
    result_version integer NOT NULL,
    PRIMARY KEY (tenant_id, assessment_id, participant_id, return_no, result_id),
    UNIQUE (tenant_id, assessment_id, participant_id, return_no, result_id, result_version),
    FOREIGN KEY (tenant_id, assessment_id, participant_id, return_no)
        REFERENCES participant_returns ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, result_id, result_version)
        REFERENCES result_events ON DELETE RESTRICT
);
CREATE TRIGGER immutable_return_result BEFORE UPDATE OR DELETE ON returned_results
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE FUNCTION freeze_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM assessments a JOIN assessment_participants p USING (tenant_id, assessment_id)
        JOIN submissions s USING (tenant_id, assessment_id, participant_id)
        WHERE a.tenant_id = NEW.tenant_id AND a.assessment_id = NEW.assessment_id
          AND a.input_revision = NEW.input_revision AND p.participant_id = NEW.participant_id
          AND p.student_id = NEW.student_id AND p.retired_at IS NULL
          AND s.attempt_id = NEW.attempt_id AND p.current_attempt_id = s.attempt_id
          AND s.lifecycle_state = 'graded'
          AND EXISTS (SELECT FROM scoring_leaves l WHERE l.tenant_id = a.tenant_id AND l.assessment_id = a.assessment_id)
          AND NOT EXISTS (
              SELECT FROM scoring_leaves l LEFT JOIN question_results q
                  ON q.tenant_id = l.tenant_id AND q.assessment_id = l.assessment_id
                  AND q.scoring_leaf_id = l.scoring_leaf_id AND q.attempt_id = s.attempt_id
              WHERE l.tenant_id = a.tenant_id AND l.assessment_id = a.assessment_id
                AND (q.result_id IS NULL OR q.outcome IN ('ungraded','unreadable','missing')
                     OR (a.scoring_mode = 'points' AND q.outcome <> 'exempt' AND q.earned_units IS NULL))
          )
    ) THEN
        RAISE EXCEPTION 'stale or misattributed return' USING ERRCODE = '23514';
    END IF;
    INSERT INTO returned_results
    SELECT tenant_id, assessment_id, NEW.participant_id, NEW.return_no, result_id, version
    FROM question_results WHERE tenant_id = NEW.tenant_id AND assessment_id = NEW.assessment_id
      AND attempt_id = NEW.attempt_id;
    RETURN NEW;
END $$;
CREATE TRIGGER snapshot_return AFTER INSERT ON participant_returns
    FOR EACH ROW EXECUTE FUNCTION freeze_return();
CREATE TRIGGER permanent_withdrawal BEFORE UPDATE ON participant_returns
    FOR EACH ROW WHEN (OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL)
    EXECUTE FUNCTION reject_history_change();

-- No student-facing snapshots or arbitrary payloads. Content and visibility
-- must be resolved from the authorized frozen source at read time.
CREATE TABLE student_mistakes (
    tenant_id text NOT NULL,
    mistake_id text NOT NULL,
    authorization_scope_id text NOT NULL,
    student_id text NOT NULL,
    term_id text NOT NULL,
    learning_item_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, mistake_id),
    UNIQUE (tenant_id, authorization_scope_id, student_id, term_id, learning_item_id),
    UNIQUE (tenant_id, mistake_id, authorization_scope_id, student_id, term_id, learning_item_id),
    FOREIGN KEY (tenant_id, authorization_scope_id) REFERENCES authorization_scopes (tenant_id, scope_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, student_id) REFERENCES users ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, term_id) REFERENCES academic_terms (tenant_id, term_id) ON DELETE RESTRICT
);

CREATE TABLE student_mistake_occurrences (
    tenant_id text NOT NULL,
    event_id text NOT NULL,
    mistake_id text NOT NULL,
    authorization_scope_id text NOT NULL,
    student_id text NOT NULL,
    term_id text NOT NULL,
    learning_item_id text NOT NULL,
    assessment_id text NOT NULL,
    participant_id text NOT NULL,
    return_no integer NOT NULL,
    attempt_id text NOT NULL,
    assessment_item_id text NOT NULL,
    result_id text NOT NULL,
    result_version integer NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    reversed_at timestamptz,
    reversal_request_id text,
    CHECK ((reversed_at IS NULL) = (reversal_request_id IS NULL)),
    UNIQUE (tenant_id, assessment_id, participant_id, return_no, assessment_item_id),
    PRIMARY KEY (tenant_id, event_id),
    UNIQUE (tenant_id, event_id, mistake_id, student_id),
    FOREIGN KEY (tenant_id, mistake_id, authorization_scope_id, student_id, term_id, learning_item_id)
        REFERENCES student_mistakes (tenant_id, mistake_id, authorization_scope_id, student_id, term_id, learning_item_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, authorization_scope_id, term_id) REFERENCES assessments (tenant_id, assessment_id, authorization_scope_id, term_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, assessment_item_id, learning_item_id) REFERENCES assessment_items (tenant_id, assessment_id, assessment_item_id, learning_item_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, participant_id, return_no, attempt_id, student_id)
        REFERENCES participant_returns (tenant_id, assessment_id, participant_id, return_no, attempt_id, student_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, attempt_id, assessment_item_id, result_id)
        REFERENCES question_results (tenant_id, assessment_id, attempt_id, assessment_item_id, result_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, participant_id, return_no, result_id, result_version)
        REFERENCES returned_results (tenant_id, assessment_id, participant_id, return_no, result_id, result_version)
        ON DELETE RESTRICT
);
CREATE UNIQUE INDEX one_active_mistake_per_slot ON student_mistake_occurrences
    (tenant_id, assessment_id, attempt_id, assessment_item_id) WHERE reversed_at IS NULL;
CREATE INDEX mistake_history ON student_mistake_occurrences (tenant_id, mistake_id, occurred_at);
CREATE TRIGGER stable_occurrence BEFORE DELETE OR UPDATE OF tenant_id, event_id, mistake_id, authorization_scope_id,
    student_id, term_id, learning_item_id, assessment_id, participant_id, return_no, attempt_id,
    assessment_item_id, result_id, result_version, occurred_at ON student_mistake_occurrences
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER permanent_reversal BEFORE UPDATE ON student_mistake_occurrences
    FOR EACH ROW WHEN (OLD.reversed_at IS NOT NULL OR NEW.reversed_at IS NULL)
    EXECUTE FUNCTION reject_history_change();

CREATE FUNCTION validate_occurrence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM assessments a
        JOIN assessment_participants p USING (tenant_id, assessment_id)
        JOIN participant_returns r USING (tenant_id, assessment_id, participant_id)
        JOIN result_events e USING (tenant_id, assessment_id)
        WHERE a.tenant_id = NEW.tenant_id AND a.assessment_id = NEW.assessment_id AND a.category <> 'drill'
          AND p.participant_id = NEW.participant_id AND p.student_id = NEW.student_id AND p.retired_at IS NULL
          AND r.return_no = NEW.return_no AND p.current_return_no = r.return_no AND r.withdrawn_at IS NULL
          AND e.result_id = NEW.result_id AND e.version = NEW.result_version
          AND e.outcome IN ('wrong','blank','partial')
        FOR SHARE OF p, r
    ) THEN
        RAISE EXCEPTION 'invalid original mistake' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER valid_source BEFORE INSERT ON student_mistake_occurrences
    FOR EACH ROW EXECUTE FUNCTION validate_occurrence();

-- Changing a return pointer or withdrawing a release retires its contributions
-- in the same transaction. Replays cannot reactivate the old release.
CREATE FUNCTION retire_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE student_mistake_occurrences SET reversed_at = clock_timestamp(),
        reversal_request_id = 'retire:' || event_id
    WHERE tenant_id = OLD.tenant_id AND assessment_id = OLD.assessment_id
      AND participant_id = OLD.participant_id AND return_no = OLD.return_no AND reversed_at IS NULL;
    RETURN NEW;
END $$;
CREATE TRIGGER reverse_withdrawal AFTER UPDATE OF withdrawn_at ON participant_returns
    FOR EACH ROW EXECUTE FUNCTION retire_return();

CREATE FUNCTION replace_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.current_return_no IS NOT NULL AND (
        NEW.retired_at IS NOT NULL OR NEW.current_return_no <= OLD.current_return_no OR NOT EXISTS (
            SELECT FROM participant_returns r WHERE r.tenant_id = NEW.tenant_id
              AND r.assessment_id = NEW.assessment_id AND r.participant_id = NEW.participant_id
              AND r.return_no = NEW.current_return_no AND r.withdrawn_at IS NULL
              AND r.student_id = NEW.student_id AND r.attempt_id = NEW.current_attempt_id
        )
    ) THEN
        RAISE EXCEPTION 'invalid return pointer' USING ERRCODE = '23514';
    END IF;
    UPDATE participant_returns SET withdrawn_at = GREATEST(clock_timestamp(), returned_at)
    WHERE tenant_id = OLD.tenant_id AND assessment_id = OLD.assessment_id
      AND participant_id = OLD.participant_id AND return_no = OLD.current_return_no AND withdrawn_at IS NULL;
    RETURN NEW;
END $$;
-- An unchanged return number cannot follow a reassignment, retirement or new attempt.
CREATE TRIGGER replace_participant_return BEFORE UPDATE OF student_id, retired_at, current_attempt_id, current_return_no
    ON assessment_participants FOR EACH ROW WHEN (
        OLD.current_return_no IS DISTINCT FROM NEW.current_return_no
        OR (OLD.current_return_no IS NOT NULL AND (
            OLD.student_id IS DISTINCT FROM NEW.student_id
            OR OLD.retired_at IS DISTINCT FROM NEW.retired_at
            OR OLD.current_attempt_id IS DISTINCT FROM NEW.current_attempt_id
        ))
    )
    EXECUTE FUNCTION replace_return();

CREATE TABLE drill_attempts (
    tenant_id text NOT NULL,
    origin_mistake_id text NOT NULL,
    origin_event_id text NOT NULL,
    target_student_id text NOT NULL,
    drill_attempt integer NOT NULL CHECK (drill_attempt > 0),
    mastered boolean NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, origin_mistake_id, drill_attempt),
    FOREIGN KEY (tenant_id, origin_event_id, origin_mistake_id, target_student_id)
        REFERENCES student_mistake_occurrences (tenant_id, event_id, mistake_id, student_id) ON DELETE RESTRICT
);
CREATE TRIGGER permanent_drill BEFORE UPDATE OR DELETE ON drill_attempts
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();
