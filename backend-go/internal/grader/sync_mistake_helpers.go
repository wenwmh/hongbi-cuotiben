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
	for _, r := range rows {
		if r.Score != nil {
			total += *r.Score
		}
		maxTotal += r.MaxScore
		if r.Status != "ok" || r.Score == nil || r.Verdict == "review" || hasPendingRecheckJSON(r.Recheck) {
			reviewCnt++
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
