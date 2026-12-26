-- Receipts are committed with the business facts. No page bytes or answers
-- are cached in the replay response.
CREATE TABLE command_receipts (
    tenant_id text NOT NULL,
    actor_id text NOT NULL,
    assessment_id text NOT NULL,
    operation text NOT NULL,
    request_id text NOT NULL CHECK (btrim(request_id) <> ''),
    payload_hash bytea NOT NULL CHECK (octet_length(payload_hash) = 32),
    response jsonb NOT NULL,
    PRIMARY KEY (tenant_id, actor_id, assessment_id, operation, request_id),
    FOREIGN KEY (tenant_id, actor_id) REFERENCES users ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id) REFERENCES assessments ON DELETE RESTRICT
);

CREATE TABLE restricted_pages (
    tenant_id text NOT NULL,
    page_id text NOT NULL,
    contents bytea NOT NULL,
    PRIMARY KEY (tenant_id, page_id),
    FOREIGN KEY (tenant_id, page_id) REFERENCES document_pages ON DELETE RESTRICT
);
CREATE TRIGGER permanent_source BEFORE UPDATE OR DELETE ON restricted_pages
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

-- Bind a class participant to the actual enrollment, including after rejoining.
CREATE TABLE participant_enrollments (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    participant_id text NOT NULL,
    class_id text NOT NULL,
    student_id text NOT NULL,
    valid_from timestamptz NOT NULL,
    member_version bigint NOT NULL,
    PRIMARY KEY (tenant_id, assessment_id, participant_id),
    FOREIGN KEY (tenant_id, assessment_id, participant_id) REFERENCES assessment_participants ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, class_id, student_id, valid_from) REFERENCES memberships ON DELETE RESTRICT
);
-- Preserve the exact enrollment for class audiences already present at upgrade.
INSERT INTO participant_enrollments
SELECT p.tenant_id,p.assessment_id,p.participant_id,m.class_id,p.student_id,m.valid_from,m.member_version
FROM assessment_participants p JOIN assessments a USING(tenant_id,assessment_id)
JOIN memberships m ON m.tenant_id=a.tenant_id AND m.class_id=a.class_id AND m.user_id=p.student_id
WHERE p.retired_at IS NULL AND m.role='student' AND m.valid_from<=statement_timestamp()
    AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp())
    AND NOT EXISTS (SELECT FROM participant_returns r WHERE r.tenant_id=p.tenant_id
      AND r.assessment_id=p.assessment_id AND r.participant_id=p.participant_id
      AND r.return_no=p.current_return_no AND r.returned_at<m.valid_from);

CREATE TRIGGER permanent_enrollment BEFORE UPDATE OR DELETE ON participant_enrollments
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE participant_exemptions (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    participant_id text NOT NULL,
    reason text NOT NULL CHECK (btrim(reason) <> ''),
    PRIMARY KEY (tenant_id, assessment_id, participant_id),
    FOREIGN KEY (tenant_id, assessment_id, participant_id) REFERENCES assessment_participants ON DELETE RESTRICT
);

-- The v1 check enumerated commands. Extend only the identity domain for
-- explicit confirmation of a shared page template.
ALTER TABLE decision_cards DROP CONSTRAINT decision_cards_check4;
ALTER TABLE decision_cards ADD CONSTRAINT typed_choice CHECK (
    (state IN ('pending','superseded') AND num_nonnulls(option_key, request_id, decided_by) = 0)
    OR (num_nonnulls(option_key, request_id, decided_by) = 3 AND (
        (state IN ('deferred','superseded') AND option_key = 'defer')
        OR (state = 'resolved' AND (
            (domain = 'extract_figure' AND option_key IN ('approve_svg','redraw','upload_svg')) OR
            (domain = 'ingest_identity' AND option_key IN ('bind','keep_anonymous','confirm_shared')) OR
            (domain = 'review_result' AND option_key IN ('confirm','request_evidence','manual_review')) OR
            (domain = 'scoring_standard' AND option_key IN ('confirm','request_evidence'))
        ))
    ))
);
ALTER TABLE decision_cards ADD UNIQUE (tenant_id, assessment_id, card_id);

CREATE TABLE decision_inputs (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    card_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('claim','whole','partial','score')),
    candidate_student_id text,
    outcome text,
    earned_units integer,
    PRIMARY KEY (tenant_id, assessment_id, card_id),
    FOREIGN KEY (tenant_id, assessment_id, card_id)
        REFERENCES decision_cards (tenant_id, assessment_id, card_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, candidate_student_id) REFERENCES users ON DELETE RESTRICT,
    CHECK ((kind = 'claim') = (candidate_student_id IS NOT NULL)),
    CHECK ((kind = 'score') = (outcome IS NOT NULL)),
    CHECK (kind = 'score' OR earned_units IS NULL)
);
CREATE TRIGGER permanent_input BEFORE UPDATE OR DELETE ON decision_inputs
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TABLE duplicate_pages (
    tenant_id text NOT NULL,
    assessment_id text NOT NULL,
    card_id text NOT NULL,
    page_id text NOT NULL,
    PRIMARY KEY (tenant_id, assessment_id, card_id, page_id),
    FOREIGN KEY (tenant_id, assessment_id, card_id) REFERENCES decision_inputs ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assessment_id, page_id)
        REFERENCES document_pages (tenant_id, assessment_id, page_id) ON DELETE RESTRICT
);
CREATE INDEX duplicate_source ON duplicate_pages (tenant_id, assessment_id, page_id);
CREATE TRIGGER permanent_duplicate BEFORE UPDATE OR DELETE ON duplicate_pages
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

-- Every reader uses the current authorization and the frozen return together.
CREATE VIEW authorized_returns AS
SELECT r.tenant_id, r.assessment_id, r.student_id, r.participant_id, r.return_no, r.attempt_id, a.show_answers
FROM participant_returns r
JOIN assessments a USING (tenant_id, assessment_id)
JOIN assessment_participants p USING (tenant_id, assessment_id, participant_id, student_id)
JOIN users u ON u.tenant_id=r.tenant_id AND u.user_id=r.student_id
WHERE r.withdrawn_at IS NULL AND r.return_no=p.current_return_no AND r.attempt_id=p.current_attempt_id
  AND p.retired_at IS NULL AND u.role='student' AND u.disabled_at IS NULL
  AND (a.scope_kind='offline' OR EXISTS (
      SELECT FROM memberships m JOIN classes c USING (tenant_id,class_id)
      LEFT JOIN participant_enrollments e ON e.tenant_id=m.tenant_id AND e.assessment_id=a.assessment_id
          AND e.participant_id=p.participant_id
      WHERE m.tenant_id=a.tenant_id AND m.class_id=a.class_id AND m.user_id=r.student_id
        AND m.role='student' AND c.archived_at IS NULL AND m.valid_from <= statement_timestamp()
        AND (m.valid_until IS NULL OR m.valid_until > statement_timestamp())
        AND ((e.valid_from=m.valid_from AND e.member_version=m.member_version AND e.student_id=m.user_id)
             OR (e.valid_from IS NULL AND m.valid_from <= r.returned_at))
  ));

CREATE TABLE clean_illustrations (
    tenant_id text NOT NULL,
    asset_key text NOT NULL,
    contents bytea NOT NULL,
    PRIMARY KEY (tenant_id, asset_key),
    FOREIGN KEY (tenant_id, asset_key) REFERENCES illustration_assets ON DELETE RESTRICT
);
CREATE TRIGGER permanent_clean_asset BEFORE UPDATE OR DELETE ON clean_illustrations
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE TRIGGER permanent_receipt BEFORE UPDATE OR DELETE ON command_receipts
    FOR EACH ROW EXECUTE FUNCTION reject_history_change();

CREATE VIEW active_audience AS
SELECT p.tenant_id,p.assessment_id,p.participant_id,p.student_id
FROM assessment_participants p
JOIN assessments a USING (tenant_id,assessment_id)
JOIN users u ON u.tenant_id=p.tenant_id AND u.user_id=p.student_id
WHERE p.retired_at IS NULL AND u.role='student' AND u.disabled_at IS NULL
  AND (a.scope_kind='offline' OR EXISTS (
    SELECT FROM participant_enrollments e JOIN memberships m ON
        (m.tenant_id,m.class_id,m.user_id,m.valid_from)=(e.tenant_id,e.class_id,e.student_id,e.valid_from)
    JOIN classes c ON c.tenant_id=m.tenant_id AND c.class_id=m.class_id
    WHERE e.tenant_id=p.tenant_id AND e.assessment_id=p.assessment_id AND e.participant_id=p.participant_id
      AND e.member_version=m.member_version AND e.student_id=p.student_id AND e.class_id=a.class_id AND c.archived_at IS NULL
      AND m.role='student' AND m.valid_from<=statement_timestamp()
      AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp())
  ));

-- The same coverage predicate drives transitions, reporting and returns.
CREATE VIEW attempt_readiness AS
SELECT s.tenant_id,s.assessment_id,s.participant_id,s.attempt_id,
    EXISTS (SELECT FROM decision_cards c LEFT JOIN duplicate_pages d USING(tenant_id,assessment_id,card_id)
        LEFT JOIN document_pages g USING(tenant_id,assessment_id,page_id)
        WHERE c.tenant_id=s.tenant_id AND c.assessment_id=s.assessment_id AND c.domain='ingest_identity'
          AND c.state IN ('pending','deferred') AND (c.participant_id=s.participant_id OR g.attempt_id=s.attempt_id)
    ) AS blocked,
    EXISTS (SELECT FROM decision_cards c JOIN question_results r USING(tenant_id,assessment_id,result_id)
        WHERE c.tenant_id=s.tenant_id AND c.assessment_id=s.assessment_id AND r.attempt_id=s.attempt_id
          AND c.state IN ('pending','deferred')
    ) AS reviewing,
    NOT EXISTS (SELECT FROM scoring_leaves l LEFT JOIN question_results r
        ON r.tenant_id=l.tenant_id AND r.assessment_id=l.assessment_id
           AND r.scoring_leaf_id=l.scoring_leaf_id AND r.attempt_id=s.attempt_id
        WHERE l.tenant_id=s.tenant_id AND l.assessment_id=s.assessment_id
          AND (r.result_id IS NULL OR r.evidence_revision<>s.page_set_revision
            OR r.outcome IN ('ungraded','missing','unreadable')
            OR (l.scoring_mode='points' AND r.outcome<>'exempt' AND r.earned_units IS NULL))
    ) AS complete
FROM submissions s JOIN assessment_participants p USING(tenant_id,assessment_id,participant_id)
WHERE s.attempt_id=p.current_attempt_id AND p.retired_at IS NULL;

CREATE INDEX attempts_by_run ON submissions (tenant_id,assessment_id,run_id);
CREATE INDEX cards_by_input ON decision_cards (tenant_id,assessment_id,dedup_key);
