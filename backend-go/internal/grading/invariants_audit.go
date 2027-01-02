package grading

import (
	"context"
	"encoding/json"
	"strings"
	"time"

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
		if len(candidateParts) > 0 {
			return nil, errConflict("非复合题不可提交小问明细")
		}
		return nil, nil
	}
	if parentScore == nil && parentVerdict == "review" {
		return nil, nil
	}
	if len(candidateParts) == 0 {
		return nil, errConflict("复合题采纳复核或修改总分必须同时提供与母题总分一致的各小问明细（partResults），请核对各小问得分后再保存")
	}

	normed, err := validateCompositeIncompleteParts(candidateParts, liveParts, stdParts)
	if err != nil {
		return nil, err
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
	rows, err := pool.Query(ctx, `SELECT id,updated_at,recheck_status,recheck_reason,recheck_part_results,review_hold,review_evidence FROM question_results WHERE id=ANY($1::text[])`, ids)
	if err != nil {
		return
	}
	defer rows.Close()
	byID := make(map[string]*QuestionResultView, len(ids))
	for i := range views {
		byID[views[i].ID] = &views[i]
	}
	for rows.Next() {
		var id string
		var version time.Time
		var audit recheckAuditState
		if rows.Scan(&id, &version, &audit.Status, &audit.Reason, &audit.PartResults, &audit.Hold, &audit.Evidence) != nil {
			return
		}
		v := byID[id]
		if v != nil && updatedAtEqual(v.UpdatedAt, version) {
			v.applyAudit(audit)
		}
	}
}

func enrichQuestionResultView(ctx context.Context, pool *pgxpool.Pool, view *QuestionResultView) {
	if view == nil {
		return
	}
	views := []QuestionResultView{*view}
	enrichQuestionResultViews(ctx, pool, views)
	*view = views[0]
}

func enrichSubmissionView(ctx context.Context, pool *pgxpool.Pool, view *SubmissionView) {
	if pool == nil || view == nil {
		return
	}
	var raw []byte
	var ver *string
	if err := pool.QueryRow(ctx,
		`SELECT grading_anomalies, grading_anomalies_version FROM submissions WHERE id = $1`, view.ID,
	).Scan(&raw, &ver); err == nil {
		if !isNullJSON(raw) {
			view.GradingAnomalies = json.RawMessage(raw)
		}
		if ver != nil && strings.TrimSpace(*ver) != "" {
			view.GradingAnomaliesVersion = ver
		}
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
	CandidateKey      string                     `json:"candidateKey"`
	Action            string                     `json:"action"`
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
