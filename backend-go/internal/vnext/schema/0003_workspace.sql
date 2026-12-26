-- Preserve the order in which the teacher supplied the subquestions.
CREATE TABLE leaf_positions (
    tenant_id text, assessment_id text, scoring_leaf_id text,
    position integer NOT NULL CHECK (position > 0),
    PRIMARY KEY (tenant_id,assessment_id,scoring_leaf_id),
    FOREIGN KEY (tenant_id,assessment_id,scoring_leaf_id) REFERENCES scoring_leaves
);
CREATE TRIGGER immutable_position BEFORE UPDATE OR DELETE ON leaf_positions
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE VIEW paper_order AS
WITH ranked AS (
    SELECT l.*,i.order_index,coalesce(p.display_no,'') AS display_no,coalesce(p.section_title,'') AS section,
        row_number() OVER (PARTITION BY l.tenant_id,l.assessment_id,l.assessment_item_id
            ORDER BY pos.position,l.scoring_leaf_id) AS part_index,
        count(*) OVER (PARTITION BY l.tenant_id,l.assessment_id,l.assessment_item_id) AS parts
    FROM scoring_leaves l JOIN assessment_items i USING(tenant_id,assessment_id,assessment_item_id)
    LEFT JOIN paper_items p USING(tenant_id,paper_revision_id,paper_item_id,revision_id)
    LEFT JOIN leaf_positions pos USING(tenant_id,assessment_id,scoring_leaf_id)
)
SELECT ranked.*,concat_ws(' · ',nullif(section,''),CASE WHEN parts>1 THEN '第 '||part_index||' 小问' END) AS part_label
FROM ranked;

CREATE TABLE mistake_mastery (
    tenant_id text, mistake_id text,
    state text NOT NULL CHECK (state IN ('pending','practicing','mastered')),
    PRIMARY KEY (tenant_id,mistake_id),
    FOREIGN KEY (tenant_id,mistake_id) REFERENCES student_mistakes
);

CREATE TABLE figure_redraw_requests (
    tenant_id text, revision_id text, figure_id text, card_id text,
    instruction text NOT NULL CHECK (btrim(instruction) <> ''),
    PRIMARY KEY(tenant_id,card_id),
    FOREIGN KEY (tenant_id,revision_id,figure_id) REFERENCES question_figures,
    FOREIGN KEY (tenant_id,card_id) REFERENCES decision_cards
);

-- Read models keep evidence and publication metadata out of student JSON.
CREATE VIEW bank_heads AS
SELECT DISTINCT ON (q.tenant_id,q.question_id) q.owner_id,q.current_revision_id,r.*
FROM questions q JOIN question_revisions r USING(tenant_id,question_id)
WHERE q.archived_at IS NULL
ORDER BY q.tenant_id,q.question_id,r.revision_no DESC;

CREATE VIEW face_panels AS
SELECT f.*,e.page_id,
    jsonb_build_object('scope',scope,'part_id',part_id,'option_key',option_key,
        'panel_index',panel_index,'panel_label',panel_label) AS placement,
    replace(encode(pic.contents,'base64'),chr(10),'') AS png,
    coalesce(provenance->>'approval' IN ('manual','reviewed') AND
       ((carrier='svg' AND svg_content IS NOT NULL
         AND svg_content !~* '<[[:space:]]*(script|style|image|use|foreignObject)\y|\mon[a-z]+\s*=|\mhref\s*=|url\s*\(' AND
         (NOT provenance ? 'gate2' OR provenance->>'sha256'=encode(sha256(convert_to(svg_content,'UTF8')),'hex')))
        OR (carrier='raster' AND figure_kind='illustration' AND pic.contents IS NOT NULL))
       AND concat(panel_label,' ',svg_content) !~* '(answer|analysis|solution|rubric|teacher_comment|comment|evidence|grading|crop|original_page|答案|解析|评分|评语|原卷|证据)',false) AS safe
FROM question_figures f JOIN evidence_units e USING(tenant_id,revision_id,evidence_unit_id)
LEFT JOIN clean_illustrations pic ON pic.tenant_id=f.tenant_id AND pic.asset_key=f.raster_asset_key;

CREATE VIEW question_faces AS
SELECT r.tenant_id,r.revision_id,
    jsonb_build_object('stem',r.stem_latex,'option_layout',r.option_layout,'option_media_mode',r.option_media_mode,
        'parts',coalesce((SELECT jsonb_agg(jsonb_build_object('id',part_id,'stem',stem_latex,
            'option_media_mode',option_media_mode) ORDER BY position) FROM question_parts p
            WHERE (p.tenant_id,p.revision_id)=(r.tenant_id,r.revision_id)),'[]'),
        'options',coalesce((SELECT jsonb_agg(jsonb_build_object('part_id',part_id,'key',option_key,
            'text',content_latex) ORDER BY owner_key,option_key) FROM question_options o
            WHERE (o.tenant_id,o.revision_id)=(r.tenant_id,r.revision_id)),'[]')) AS face,
    coalesce(panels.teacher,'[]') AS teacher,coalesce(panels.student,'[]') AS student,
    coalesce(panels.unsafe,0) + (SELECT count(*) FROM decision_cards d
        WHERE (d.tenant_id,d.revision_id)=(r.tenant_id,r.revision_id)
        AND d.domain='extract_figure' AND d.state IN ('pending','deferred'))
    + (SELECT count(*) FROM question_options o
        LEFT JOIN question_parts p USING(tenant_id,revision_id,part_id)
        WHERE (o.tenant_id,o.revision_id)=(r.tenant_id,r.revision_id)
        AND coalesce(p.option_media_mode,r.option_media_mode)='per_option_figures'
        AND NOT EXISTS(SELECT FROM question_figures f
            WHERE (f.tenant_id,f.revision_id,f.owner_key,f.option_key)=(o.tenant_id,o.revision_id,o.owner_key,o.option_key))) AS blocked
FROM question_revisions r LEFT JOIN LATERAL (
    SELECT jsonb_agg(placement || jsonb_build_object('figure_id',figure_id,'figure_kind',figure_kind,
        'carrier',CASE WHEN safe THEN carrier ELSE 'pending' END,'svg_content',CASE WHEN safe THEN svg_content END,
        'clean_illustration',CASE WHEN safe THEN png END,'evidence_unit_id',evidence_unit_id)
        ORDER BY owner_key,option_key NULLS FIRST,panel_index) teacher,
        jsonb_agg(placement || jsonb_build_object('svg',svg_content,'png',png)
        ORDER BY owner_key,option_key NULLS FIRST,panel_index) FILTER(WHERE safe) student,
        count(*) FILTER(WHERE NOT safe) unsafe
    FROM face_panels f WHERE (f.tenant_id,f.revision_id)=(r.tenant_id,r.revision_id)
) panels ON true;

CREATE VIEW visible_mistakes AS
SELECT m.tenant_id,m.mistake_id,m.student_id,u.display_name,m.authorization_scope_id,m.term_id,
       m.assessment_id,a.owner_id,a.category,m.occurred_at,v.show_answers,
       coalesce(ms.state,'pending') mastery,i.revision_id,coalesce(i.revision_id,m.learning_item_id) question_key,
       fi.stem_latex free_stem
FROM student_mistake_occurrences m
JOIN authorized_returns v USING(tenant_id,assessment_id,participant_id,student_id,attempt_id,return_no)
JOIN assessments a USING(tenant_id,assessment_id,term_id,authorization_scope_id)
JOIN assessment_items i USING(tenant_id,assessment_id,assessment_item_id,learning_item_id)
JOIN users u ON u.tenant_id=m.tenant_id AND u.user_id=m.student_id
LEFT JOIN free_items fi ON (fi.tenant_id,fi.assessment_id,fi.free_item_id)=(i.tenant_id,i.assessment_id,i.free_item_id)
LEFT JOIN mistake_mastery ms ON ms.tenant_id=m.tenant_id AND ms.mistake_id=m.mistake_id
WHERE m.reversed_at IS NULL AND a.category IN ('homework','exit_ticket');
