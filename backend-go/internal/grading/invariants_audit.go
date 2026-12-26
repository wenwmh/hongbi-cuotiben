package grading

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

func parsePartResults(raw []byte) []grader.GradedPartResult {
	if isNullJSON(raw) {
		return nil
	}
	var out []grader.GradedPartResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return out
}

func parseStandardParts(raw []byte) []grader.StandardPartItem {
	if isNullJSON(raw) {
		return nil
	}
	var out []grader.StandardPartItem
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return out
}

// validateCompositePartAdoption ensures composite questions never split parent score from child parts (#102).
// Returns normalized parts to persist, or a 409 Conflict error if parts are missing/inconsistent.
func validateCompositePartAdoption(
	parentVerdict string,
	parentScore *float64,
	parentMax float64,
	candidateParts []grader.GradedPartResult,
	liveParts []grader.GradedPartResult,
	stdParts []grader.StandardPartItem,
) ([]grader.GradedPartResult, error) {
	isComposite := len(liveParts) > 0 || len(stdParts) > 0
	if !isComposite {
		return nil, nil
	}
	if parentScore == nil && parentVerdict == "review" {
		return nil, nil
	}
	if len(candidateParts) == 0 {
		return nil, errConflict("复合题采纳复核或修改总分必须同时提供与母题总分一致的各小问明细（partResults），请核对各小问得分后再保存")
	}

	normed, err := validateCompositeParts(candidateParts, liveParts, stdParts)
	if err != nil {
		return nil, err
	}
	for _, pr := range normed {
		if pr.Score == nil || strings.TrimSpace(pr.Verdict) == "review" {
			return nil, errConflict(fmt.Sprintf("复合题小问「%s」仍处于待核状态，母题不能直接采纳为确定成绩", pr.PartNo))
		}
	}
	if violations := grader.ValidateCompositePartResultsInvariant(parentVerdict, parentScore, parentMax, normed); len(violations) > 0 {
		return nil, errConflict("复合题母题总分与小问明细不守恒：" + violations[0].Message)
	}
	return normed, nil
}

func compositePartScoreSum(parts []grader.GradedPartResult) (float64, bool) {
	if len(parts) == 0 {
		return 0, false
	}
	var sum float64
	for _, p := range parts {
		if p.Score == nil || strings.TrimSpace(p.Verdict) == "review" {
			return 0, false
		}
		sum += *p.Score
	}
	return round2(sum), true
}

func enrichQuestionResultViews(ctx context.Context, pool *pgxpool.Pool, views []QuestionResultView) {
	if pool == nil || len(views) == 0 {
		return
	}
	ids := make([]string, len(views))
	for i := range views {
		ids[i] = views[i].ID
	}
	rows, err := pool.Query(ctx,
		`SELECT id, recheck_status, recheck_reason, recheck_part_results FROM question_results WHERE id = ANY($1::text[])`, ids,
	)
	if err != nil {
		return
	}
	defer rows.Close()
	type auditPair struct {
		status *string
		reason *string
		parts  json.RawMessage
	}
	byID := make(map[string]auditPair, len(ids))
	for rows.Next() {
		var id string
		var st, rs *string
		var pr []byte
		if rows.Scan(&id, &st, &rs, &pr) == nil {
			var raw json.RawMessage
			if !isNullJSON(pr) {
				raw = json.RawMessage(pr)
			}
			byID[id] = auditPair{status: st, reason: rs, parts: raw}
		}
	}
	for i := range views {
		if ap, ok := byID[views[i].ID]; ok {
			views[i].RecheckStatus = ap.status
			views[i].RecheckReason = ap.reason
			views[i].RecheckPartResults = ap.parts
		}
	}
}

func enrichQuestionResultView(ctx context.Context, pool *pgxpool.Pool, view *QuestionResultView) {
	if pool == nil || view == nil {
		return
	}
	var st, rs *string
	var pr []byte
	if err := pool.QueryRow(ctx,
		`SELECT recheck_status, recheck_reason, recheck_part_results FROM question_results WHERE id = $1`, view.ID,
	).Scan(&st, &rs, &pr); err == nil {
		view.RecheckStatus = st
		view.RecheckReason = rs
		if !isNullJSON(pr) {
			view.RecheckPartResults = json.RawMessage(pr)
		}
	}
}

func enrichSubmissionView(ctx context.Context, pool *pgxpool.Pool, view *SubmissionView) {
	if pool == nil || view == nil {
		return
	}
	var raw []byte
	if err := pool.QueryRow(ctx,
		`SELECT grading_anomalies FROM submissions WHERE id = $1`, view.ID,
	).Scan(&raw); err == nil && !isNullJSON(raw) {
		view.GradingAnomalies = json.RawMessage(raw)
	}
}

func enrichSubmissionDetail(ctx context.Context, pool *pgxpool.Pool, subView *SubmissionView, enriched []enrichedSubmissionResult) {
	enrichSubmissionView(ctx, pool, subView)
	if len(enriched) == 0 {
		return
	}
	qrViews := make([]QuestionResultView, len(enriched))
	for i := range enriched {
		qrViews[i] = enriched[i].QuestionResultView
	}
	enrichQuestionResultViews(ctx, pool, qrViews)
	for i := range enriched {
		enriched[i].QuestionResultView = qrViews[i]
	}
}

type resolveRecheckReq struct {
	Choice            string                     `json:"choice"`
	ExpectedUpdatedAt *string                    `json:"expectedUpdatedAt"`
	Score             *float64                   `json:"score"`
	Verdict           *string                    `json:"verdict"`
	Comment           *string                    `json:"comment"`
	ErrorTag          json.RawMessage            `json:"errorTag"`
	PartResults       *[]grader.GradedPartResult `json:"partResults"`
}

func normalizeRecheckChoice(raw string) (string, bool) {
	switch strings.TrimSpace(raw) {
	case "primary", "keep_primary":
		return "primary", true
	case "recheck", "adopt_recheck":
		return "recheck", true
	case "custom":
		return "custom", true
	default:
		return "", false
	}
}
