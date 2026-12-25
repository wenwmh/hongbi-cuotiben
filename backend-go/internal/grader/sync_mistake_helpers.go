package grader

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// RecomputeSubmissionTx recalculates totals, needs_review_count, and clears cached exports.
func RecomputeSubmissionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	sub sqlcgen.LockSubmissionByIDRow,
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
		if r.Status == "needs_review" {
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

// CleanupRetiredFigureKeys performs fail-closed reference checks across questions, paper_questions,
// mistakes, spatial_regions.crop_image_key, and nested parts[].structuredOptions before deleting.
func CleanupRetiredFigureKeys(ctx context.Context, q *sqlcgen.Queries, store storage.Store, keys []string) {
	if store == nil || q == nil || len(keys) == 0 {
		return
	}
	seen := make(map[string]bool)
	for _, k := range keys {
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		directProbe := mustMarshalNoEscape([]map[string]string{{"figureImageKey": k}})
		nestedProbe := mustMarshalNoEscape([]map[string]any{
			{"structuredOptions": []map[string]string{{"figureImageKey": k}}},
		})
		ref, err := q.IsFigureKeyReferenced(ctx, sqlcgen.IsFigureKeyReferencedParams{
			FigureImageKey: &k,
			Column2:        directProbe,
			Column3:        nestedProbe,
		})
		// Fail-closed: if DB check errors or key is still referenced anywhere, never delete!
		if err != nil || ref {
			continue
		}
		_ = store.Delete(ctx, k)
	}
}

// CleanupRetiredSliceKeys performs fail-closed reference checks across question_results.answer_slice_key
// and spatial_regions.crop_image_key before physically deleting retired answer slices.
func CleanupRetiredSliceKeys(ctx context.Context, q *sqlcgen.Queries, store storage.Store, keys []string) {
	if store == nil || q == nil || len(keys) == 0 {
		return
	}
	seen := make(map[string]bool)
	for _, k := range keys {
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		ref, err := q.IsAnswerSliceKeyReferenced(ctx, &k)
		if err != nil || ref {
			continue
		}
		_ = store.Delete(ctx, k)
	}
}

func CleanupRetiredCorrectionKeys(ctx context.Context, store storage.Store, keys []string) {
	if store == nil {
		return
	}
	seen := make(map[string]bool)
	for _, k := range keys {
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		_ = store.Delete(ctx, k)
	}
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
