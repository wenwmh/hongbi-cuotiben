package aiengine

import (
	"context"
	"crypto/hmac"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

func (e *Engine) Grade(ctx context.Context, a service.Actor, in GradeTask) (GradeResult, error) {
	var out GradeResult
	if in.Assessment == "" || in.Run == "" || in.Leaf == "" || in.Attempt == "" || in.Expected < 0 || in.StandardRevision <= 0 {
		return out, ErrInvalid
	}
	id := hash("grade", in.Assessment, in.Attempt, in.Run, in.Leaf, in.Expected, in.StandardRevision)
	var done, missing bool
	var g grading
	_, err := e.domain.AICommand(ctx, a, in.Assessment, func(c service.AITransaction) error {
		g = grading{in: in, target: service.Target{Request: service.Request{RequestID: id}, Attempt: in.Attempt,
			Run: in.Run, Leaf: in.Leaf, Expected: in.Expected, Reason: "独立复核"}}
		if err := g.loadStandard(ctx, c); err != nil {
			return err
		}
		g.task = e.task(a, in.Assessment, g.std.Item, id)
		var err error
		done, err = g.claim(ctx, c.Tx(), hash(in), &out)
		if err != nil || done {
			return err
		}
		if err = c.CheckTask(g.target); err != nil {
			return err
		}
		err = g.collect(ctx, c.Tx())
		missing = errors.Is(err, ErrEvidence)
		if err != nil && !missing {
			return err
		}
		raw, err := json.Marshal(struct {
			Manifest GradeTask
			Coverage []coverage
		}{in, g.evidence})
		if err != nil {
			return err
		}
		tag, err := c.Tx().Exec(ctx, `INSERT INTO ai_grades(tenant_id,job,assessment_id,attempt_id,run_id,leaf,standard_revision,expected,evidence)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
			a.Tenant, id, in.Assessment, in.Attempt, in.Run, in.Leaf, in.StandardRevision, in.Expected, raw)
		if err != nil {
			return err
		}
		// A previous worker lost its lease with an unknown upstream outcome.
		if tag.RowsAffected() != 1 {
			missing = true
		}
		return nil
	})
	if err != nil || done {
		return out, err
	}
	if err = g.judge(ctx, missing); err != nil {
		return GradeResult{}, err
	}
	return g.commit(ctx)
}

func (g *grading) loadStandard(ctx context.Context, c service.AITransaction) error {
	s := &g.std
	err := c.Tx().QueryRow(ctx, `SELECT l.assessment_item_id,l.standard_revision,l.standard,l.max_units,
 coalesce(q.stem_latex,f.stem_latex)
 || coalesce((SELECT string_agg(E'\n'||p.stem_latex,'' ORDER BY p.position)
   FROM question_parts p WHERE (p.tenant_id,p.revision_id)=(i.tenant_id,i.revision_id)),'')
 || coalesce((SELECT string_agg(E'\n'||o.owner_key||o.option_key||'.'||o.content_latex,'' ORDER BY o.owner_key,o.option_key)
   FROM question_options o WHERE (o.tenant_id,o.revision_id)=(i.tenant_id,i.revision_id)),'')
 FROM scoring_leaves l JOIN assessment_items i USING(tenant_id,assessment_id,assessment_item_id)
 LEFT JOIN question_revisions q ON (q.tenant_id,q.revision_id)=(i.tenant_id,i.revision_id)
 LEFT JOIN free_items f ON (f.tenant_id,f.free_item_id)=(i.tenant_id,i.free_item_id)
 WHERE l.tenant_id=$1 AND l.assessment_id=$2 AND l.scoring_leaf_id=$3`, c.Tenant, g.in.Assessment, g.in.Leaf).
		Scan(&s.Item, &s.Revision, &s.Answer, &s.Max, &s.Stem)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && g.in.StandardRevision != s.Revision {
		return ErrStale
	}
	return err
}

// Slice at native resolution. Keep annotated figures first and fail the
// entire review if a single requested region or attempt page is missing.
func (g *grading) collect(ctx context.Context, tx pgx.Tx) error {
	regions := g.in.Regions
	if len(regions) == 0 || len(regions) > 96 {
		return ErrEvidence
	}
	var pages int
	err := tx.QueryRow(ctx, "SELECT count(*) FROM document_pages WHERE tenant_id=$1 AND assessment_id=$2 AND attempt_id=$3",
		g.actor.Tenant, g.in.Assessment, g.in.Attempt).Scan(&pages)
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, r := range regions {
		seen[r.Page] = true
	}
	if pages != len(seen) {
		return ErrEvidence
	}
	ordered := slices.Clone(regions)
	slices.SortStableFunc(ordered, func(a, b Region) int {
		if (a.Kind == "annotated_figure") == (b.Kind == "annotated_figure") {
			return 0
		}
		if a.Kind == "annotated_figure" {
			return -1
		}
		return 1
	})
	pixels := 0
	for chunk := range slices.Chunk(ordered, 6) {
		for _, r := range chunk {
			s, err := readSlice(ctx, tx, g.actor.Tenant, g.in.Attempt, g.in.Assessment, "", r)
			if err != nil {
				return err
			}
			pixels += len(s.raw.Pix) / 4
			if pixels > maxPixels {
				return ErrEvidence
			}
			g.parts = append(g.parts, s)
			g.evidence = append(g.evidence, s.coverage)
		}
	}
	return nil
}

func (g *grading) freeze(ctx context.Context, first bool, read any) error {
	raw, err := json.Marshal(read)
	if err != nil {
		return err
	}
	_, err = g.domain.AICommand(ctx, g.actor, g.in.Assessment, func(c service.AITransaction) error {
		if err := c.CheckTask(g.target); err != nil {
			return err
		}
		tag, err := c.Tx().Exec(ctx, `UPDATE ai_grades g SET first_read=CASE WHEN $4 THEN $5 ELSE first_read END,
  second_read=CASE WHEN $4 THEN second_read ELSE $5 END FROM ai_jobs j
  WHERE (g.tenant_id,g.job)=(j.tenant_id,j.job) AND j.tenant_id=$1 AND j.job=$2 AND j.lease=$3
  AND j.expires>clock_timestamp() AND j.result IS NULL AND g.audit IS NULL
  AND (g.first_read IS NULL)=$4 AND g.second_read IS NULL`, g.actor.Tenant, g.id, g.lease, first, raw)
		if err == nil && tag.RowsAffected() != 1 {
			return ErrStale
		}
		return err
	})
	return err
}

func (g *grading) commit(ctx context.Context) (GradeResult, error) {
	var out GradeResult
	_, err := g.domain.AICommand(ctx, g.actor, g.in.Assessment, func(c service.AITransaction) error {
		a := g.audit
		pending := a.Signature == ""
		if !pending && !hmac.Equal([]byte(a.Signature), []byte(g.sealGrade(a))) {
			return ErrReview
		}
		chosen := a.Choices[0]
		g.target.Reason = a.Reason
		raw, err := json.Marshal(a)
		if err != nil {
			return err
		}
		tag, err := c.Tx().Exec(ctx, `UPDATE ai_grades SET audit=$3
    WHERE tenant_id=$1 AND job=$2 AND audit IS NULL
    AND ($4 OR (first_read=$3::jsonb->'First' AND second_read=$3::jsonb->'Blind'))`,
			g.actor.Tenant, g.id, raw, pending)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrStale
		}
		receipt, err := c.RecordReview(service.Score{Target: g.target, Outcome: chosen.Outcome, Earned: chosen.Earned}, pending)
		if err != nil {
			return err
		}
		out = GradeResult{Receipt: receipt, Reason: a.Reason, ReviewReceipt: a.Signature}
		if pending {
			out.Choices = a.Choices
		}
		tag, err = c.Tx().Exec(ctx, `UPDATE ai_grades SET result_id=$3,version=$4
   WHERE tenant_id=$1 AND job=$2 AND result_id IS NULL`, g.actor.Tenant, g.id, out.ID, out.Version)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrStale
		}
		return g.finish(ctx, c.Tx(), out)
	})
	if err != nil {
		return GradeResult{}, err
	}
	return out, nil
}

// DecideReview accepts the second stored candidate without trusting score
// fields from the client. Other choices retain the domain's original CAS.
func (e *Engine) DecideReview(ctx context.Context, a service.Actor, assessment string, in service.Decision) (service.Receipt, error) {
	if in.Option != "alternate" {
		return e.domain.Decide(ctx, a, assessment, in)
	}
	if assessment == "" || in.RequestID == "" || in.Card == "" || in.Expected <= 0 {
		return service.Receipt{}, ErrInvalid
	}
	var out service.Receipt
	t := e.task(a, assessment, in.Card, hash("choose", a, in.RequestID))
	_, err := e.domain.AICommand(ctx, a, assessment, func(c service.AITransaction) error {
		done, err := t.claim(ctx, c.Tx(), hash(assessment, in), &out)
		if done || err != nil {
			return err
		}
		var raw []byte
		err = c.Tx().QueryRow(ctx, `SELECT g.audit FROM ai_grades g JOIN decision_cards b USING(tenant_id,assessment_id,run_id,result_id)
   WHERE b.tenant_id=$1 AND b.assessment_id=$2 AND b.card_id=$3 AND b.expected_version=$4
    AND b.state='pending' AND g.version=$4`, a.Tenant, assessment, in.Card, in.Expected).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrStale
		}
		if err != nil {
			return err
		}
		var audit audit
		if json.Unmarshal(raw, &audit) != nil || len(audit.Choices) < 2 || audit.Choices[1].Key != "alternate" {
			return ErrInvalid
		}
		alt := audit.Choices[1]
		decision := in
		decision.Option = "confirm"
		if out, err = c.SelectReview(decision, alt.Outcome, alt.Earned); err != nil {
			return err
		}
		return t.finish(ctx, c.Tx(), out)
	})
	if err != nil {
		return service.Receipt{}, err
	}
	return out, nil
}
