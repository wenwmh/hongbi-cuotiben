-- Installed transactionally after vNext migrations. No changes to the core schema.
CREATE TABLE ai_budget (
 tenant_id text REFERENCES tenants, scope text, used integer NOT NULL CHECK(used>0),
 PRIMARY KEY(tenant_id,scope)
);
CREATE TABLE ai_jobs (
 tenant_id text REFERENCES tenants, job text, fingerprint text NOT NULL, lease text NOT NULL,
 expires timestamptz NOT NULL, result jsonb, PRIMARY KEY(tenant_id,job)
);
CREATE TABLE ai_calls (
 tenant_id text, job text, step text, lease text NOT NULL, tool text NOT NULL, input_digest text NOT NULL,
 state text NOT NULL CHECK(state IN ('started','done','unknown','cancelled','failed')),
 tokens bigint NOT NULL DEFAULT 0, output_digest text, started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,job,step), FOREIGN KEY(tenant_id,job) REFERENCES ai_jobs
);
CREATE TABLE ai_drafts (
 tenant_id text, revision_id text, batch text NOT NULL, question_id text NOT NULL, run_id text NOT NULL,
 plan_digest text NOT NULL, published_id text, PRIMARY KEY(tenant_id,revision_id),
 UNIQUE(tenant_id,question_id), FOREIGN KEY(tenant_id,question_id,revision_id) REFERENCES question_revisions(tenant_id,question_id,revision_id),
 FOREIGN KEY(tenant_id,question_id,published_id) REFERENCES published_questions(tenant_id,question_id,revision_id)
);
CREATE TABLE ai_panels (
 tenant_id text, revision_id text, figure_id text, spec jsonb NOT NULL,
 approval text, version integer NOT NULL DEFAULT 1, state text NOT NULL DEFAULT 'planned'
 CHECK(state IN ('planned','pending','approved')), candidate jsonb,
 PRIMARY KEY(tenant_id,revision_id,figure_id),
 FOREIGN KEY(tenant_id,revision_id) REFERENCES ai_drafts,
 FOREIGN KEY(tenant_id,revision_id,figure_id) REFERENCES question_figures
);
CREATE TABLE ai_draws (
 tenant_id text, revision_id text, figure_id text, version integer, round_no integer CHECK(round_no BETWEEN 1 AND 3),
 candidate jsonb NOT NULL, job text NOT NULL,
 PRIMARY KEY(tenant_id,job,round_no), FOREIGN KEY(tenant_id,job) REFERENCES ai_jobs,
 FOREIGN KEY(tenant_id,revision_id,figure_id) REFERENCES ai_panels
);
CREATE TABLE ai_grades (
 tenant_id text, job text, assessment_id text NOT NULL, attempt_id text NOT NULL, run_id text NOT NULL,
 leaf text NOT NULL, standard_revision integer NOT NULL, expected integer NOT NULL, evidence jsonb NOT NULL,
 first_read jsonb, second_read jsonb, audit jsonb, result_id text, version integer,
 PRIMARY KEY(tenant_id,job), UNIQUE(tenant_id,assessment_id,result_id,version),
 FOREIGN KEY(tenant_id,job) REFERENCES ai_jobs,
 FOREIGN KEY(tenant_id,assessment_id,attempt_id) REFERENCES submissions(tenant_id,assessment_id,attempt_id),
 FOREIGN KEY(tenant_id,assessment_id,leaf) REFERENCES scoring_leaves(tenant_id,assessment_id,scoring_leaf_id)
);
CREATE TRIGGER immutable_draw BEFORE UPDATE OR DELETE ON ai_draws
 FOR EACH ROW EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER immutable_job BEFORE UPDATE OR DELETE ON ai_jobs
 FOR EACH ROW WHEN (OLD.result IS NOT NULL) EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER immutable_grade BEFORE UPDATE OR DELETE ON ai_grades
 FOR EACH ROW WHEN (OLD.result_id IS NOT NULL) EXECUTE FUNCTION reject_history_change();

CREATE TABLE ai_sources (
 tenant_id text, page_id text, owner_id text NOT NULL, batch text NOT NULL,
 PRIMARY KEY(tenant_id,page_id), FOREIGN KEY(tenant_id,page_id) REFERENCES document_pages,
 FOREIGN KEY(tenant_id,owner_id) REFERENCES users
);

CREATE TRIGGER frozen_manifest BEFORE UPDATE OF spec,tenant_id,revision_id,figure_id ON ai_panels
 FOR EACH ROW EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER frozen_grade_input BEFORE UPDATE OF evidence,attempt_id,assessment_id,run_id,leaf,standard_revision,expected ON ai_grades
 FOR EACH ROW EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER frozen_review BEFORE UPDATE OF audit ON ai_grades
 FOR EACH ROW WHEN (OLD.audit IS NOT NULL) EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER frozen_source BEFORE UPDATE OR DELETE ON ai_sources
 FOR EACH ROW EXECUTE FUNCTION reject_history_change();
CREATE TRIGGER frozen_call BEFORE UPDATE OR DELETE ON ai_calls
 FOR EACH ROW WHEN (OLD.state <> 'started') EXECUTE FUNCTION reject_history_change();
