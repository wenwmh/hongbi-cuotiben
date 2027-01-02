package grader

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// RecomputeSubmissionTx recalculates totals, needs_review_count, and clears cached exports.
func RecomputeSubmissionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	sub sqlcgen.Submission,
	nextStatus, progressText string,
	errPtr, answerSheetWarning *string,
) (sqlcgen.UpdateSubmissionTotalsRow, *string, *string, error) {
	rows, err := q.ListQuestionResultsBySubmissionID(ctx, sub.ID)
	if err != nil {
		return sqlcgen.UpdateSubmissionTotalsRow{}, nil, nil, err
	}
	var total, maxTotal float64
	var reviewCnt int32
	placeholderIDs := make([]string, 0)
	for _, r := range rows {
		if r.Score != nil {
			total += *r.Score
		}
		maxTotal += r.MaxScore
		isPh := IsPlaceholderQuestionNo(r.QuestionNo)
		if isPh {
			placeholderIDs = append(placeholderIDs, r.ID)
		}
		if r.Status != "ok" || r.Score == nil || r.Verdict == "review" || hasPendingRecheckJSON(r.Recheck) || isPh {
			reviewCnt++
		}
	}
	if q != nil && q.DB() != nil {
		var dbReviewCnt int32
		if qErr := q.DB().QueryRow(ctx, `
			SELECT
				coalesce((
					SELECT count(*)::int FROM question_results r
					WHERE r.submission_id = $1
					  AND (r.status <> 'ok' OR r.score IS NULL OR r.verdict NOT IN ('correct','wrong','partial','blank') OR r.review_hold IS NOT NULL OR r.recheck->>'status' = 'pending' OR r.id = ANY($2::text[]))
				), 0)
				+ coalesce((
					SELECT CASE WHEN jsonb_typeof(s.grading_anomalies) = 'array' THEN jsonb_array_length(s.grading_anomalies) ELSE 0 END
					FROM submissions s WHERE s.id = $1
				), 0)`, sub.ID, placeholderIDs).Scan(&dbReviewCnt); qErr == nil {
			reviewCnt = dbReviewCnt
		}
	}
	updated, err := q.UpdateSubmissionTotals(ctx, sqlcgen.UpdateSubmissionTotalsParams{
		ID: sub.ID, Status: nextStatus, ProgressText: progressText, Error: errPtr,
		TotalScore: &total, MaxScore: &maxTotal, NeedsReviewCount: reviewCnt,
		AnswerSheetWarning: answerSheetWarning, UpdatedAt: NextMonotonicTime(sub.UpdatedAt),
	})
	return updated, sub.ExportKey, sub.ExportDetailedKey, err
}

// CleanupRetiredAssets checks figures, answer slices and corrections together
// after commit. A failed reference check leaves the files for the next scan.
func CleanupRetiredAssets(ctx context.Context, pool *pgxpool.Pool, store storage.Store, groups ...[]string) {
	var keys []string
	for _, group := range groups {
		keys = append(keys, group...)
	}
	_ = db.DeleteOrphans(ctx, pool, store, keys)
}

func collectCorrectionKeys(raw []byte) []string {
	if len(raw) == 0 {
		return nil
	}
	var items []struct {
		ImageKey *string `json:"imageKey"`
	}
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil
	}
	var keys []string
	for _, it := range items {
		if it.ImageKey != nil && *it.ImageKey != "" {
			keys = append(keys, *it.ImageKey)
		}
	}
	return keys
}

func isWrongVerdict(v string) bool { return v == "wrong" || v == "partial" || v == "blank" }

func isUnverifiedAIQuestion(poolStatus, answerSource string) bool {
	if poolStatus != "" {
		return poolStatus != "verified" && answerSource != "official" && answerSource != "teacher"
	}
	return answerSource == "ai_generated" || answerSource == "ai_unverified"
}

func hasUnresolvedAIWarningText(text string) bool {
	return strings.Contains(text, "冲突待核") || strings.Contains(text, "未经数值沙箱验证")
}

func hasUnresolvedAIWarningInTextOrParts(analysis string, rawParts []byte) bool {
	if hasUnresolvedAIWarningText(analysis) {
		return true
	}
	if !hasNonEmptyJSONArr(rawParts) {
		return false
	}
	var parts []struct {
		AnalysisLatex    string `json:"analysisLatex"`
		AnalysisLatexAlt string `json:"analysis_latex"`
	}
	if err := json.Unmarshal(rawParts, &parts); err == nil {
		for _, p := range parts {
			if hasUnresolvedAIWarningText(p.AnalysisLatex) || hasUnresolvedAIWarningText(p.AnalysisLatexAlt) {
				return true
			}
		}
		return false
	}
	return hasUnresolvedAIWarningText(string(rawParts))
}

// isConfirmedWrongResultTx enforces the unified mistake quarantine gate:
// only settled (status="ok"), scored (score!=nil), wrong/partial/blank results with non-placeholder
// question numbers, no pending recheck, and no review_hold may enter or remain in mistakes.
func isConfirmedWrongResultTx(ctx context.Context, q *sqlcgen.Queries, res sqlcgen.QuestionResult) bool {
	if !isWrongVerdict(res.Verdict) || IsPlaceholderQuestionNo(res.QuestionNo) || hasPendingRecheckJSON(res.Recheck) {
		return false
	}
	if res.ID != "" && q != nil && q.DB() != nil {
		var dbStatus string
		var dbHasScore, dbHasHold bool
		err := q.DB().QueryRow(ctx,
			`SELECT status, (score IS NOT NULL), (review_hold IS NOT NULL) FROM question_results WHERE id = $1`,
			res.ID,
		).Scan(&dbStatus, &dbHasScore, &dbHasHold)
		if err == nil {
			if dbHasHold {
				return false
			}
			effStatus := res.Status
			if effStatus == "" {
				effStatus = dbStatus
			}
			hasScore := res.Score != nil || (res.Status == "" && dbHasScore)
			return effStatus == "ok" && hasScore
		}
	}
	return res.Status == "ok" && res.Score != nil
}

func hasPendingRecheckJSON(raw []byte) bool {
	if len(raw) < 2 {
		return false
	}
	var rc struct {
		Status string `json:"status"`
	}
	return json.Unmarshal(raw, &rc) == nil && rc.Status == "pending"
}

func normalizeHistoryIDs(ids []string) []string {
	seen := make(map[string]bool, len(ids))
	var out []string
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) > 100 {
		out = out[len(out)-100:]
	}
	return out
}

func parseStringSliceJSON(raw []byte) []string {
	if len(raw) == 0 {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func nonEmptyArrayBytes(raw []byte) []byte {
	s := strings.TrimSpace(string(raw))
	if len(s) < 2 || s[0] != '[' || s[len(s)-1] != ']' {
		return []byte("[]")
	}
	return []byte(s)
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}
