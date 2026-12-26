package grading

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

type recheckAuditState struct {
	Status      *string
	Reason      *string
	PartResults []byte
}

func loadRecheckAuditTx(ctx context.Context, tx pgx.Tx, resultID string) (recheckAuditState, error) {
	var st recheckAuditState
	err := tx.QueryRow(ctx,
		`SELECT recheck_status, recheck_reason, recheck_part_results FROM question_results WHERE id = $1`,
		resultID,
	).Scan(&st.Status, &st.Reason, &st.PartResults)
	return st, err
}

func updateRecheckAuditTx(ctx context.Context, tx pgx.Tx, resultID string, st recheckAuditState) error {
	var partsParam any
	if !isNullJSON(st.PartResults) {
		partsParam = st.PartResults
	}
	_, err := tx.Exec(ctx,
		`UPDATE question_results SET recheck_status = $2, recheck_reason = $3, recheck_part_results = $4 WHERE id = $1`,
		resultID, st.Status, st.Reason, partsParam,
	)
	return err
}

func enrichSubmissionViews(ctx context.Context, pool *pgxpool.Pool, views []SubmissionView) {
	if pool == nil || len(views) == 0 {
		return
	}
	ids := make([]string, len(views))
	for i := range views {
		ids[i] = views[i].ID
	}
	rows, err := pool.Query(ctx, `SELECT id, grading_anomalies FROM submissions WHERE id = ANY($1::text[])`, ids)
	if err != nil {
		return
	}
	defer rows.Close()
	byID := make(map[string]json.RawMessage, len(ids))
	for rows.Next() {
		var id string
		var raw []byte
		if rows.Scan(&id, &raw) == nil && !isNullJSON(raw) {
			byID[id] = json.RawMessage(raw)
		}
	}
	for i := range views {
		if raw, ok := byID[views[i].ID]; ok {
			views[i].GradingAnomalies = raw
		}
	}
}

// validatePatchPartResultsReq enforces basic structural & field-level validity on PATCH partResults (#100/#102 P0-1).
func validatePatchPartResultsReq(parts []grader.GradedPartResult) error {
	if len(parts) > 20 {
		return errBadRequest("数据校验失败")
	}
	for _, pr := range parts {
		pNo := strings.TrimSpace(pr.PartNo)
		if pNo == "" || len([]rune(pNo)) > 64 || !noNul(pNo) {
			return errBadRequest("数据校验失败")
		}
		if pr.PartID != "" && !validIDRe.MatchString(pr.PartID) {
			return errBadRequest("数据校验失败")
		}
		if !allowedVerdicts[pr.Verdict] {
			return errBadRequest("数据校验失败")
		}
		if !isValidScore(pr.MaxScore) {
			return errBadRequest("数据校验失败")
		}
		if pr.Score != nil && (!isValidScore(*pr.Score) || *pr.Score > pr.MaxScore+1e-9) {
			return errBadRequest("数据校验失败")
		}
		if !noNul(pr.StudentAnswerLatex) || len([]rune(pr.StudentAnswerLatex)) > 100000 ||
			!noNul(pr.Comment) || len([]rune(pr.Comment)) > 100000 {
			return errBadRequest("数据校验失败")
		}
		if pr.ErrorTag != nil && !allowedErrorTags[*pr.ErrorTag] {
			return errBadRequest("数据校验失败")
		}
		if len(pr.StepScores) > 30 || len(pr.StudentSteps) > 60 {
			return errBadRequest("数据校验失败")
		}
		for _, st := range pr.StepScores {
			if strings.TrimSpace(st.Step) == "" || len([]rune(st.Step)) > 400 || !noNul(st.Step) ||
				!noNul(st.Note) || len([]rune(st.Note)) > 1000 ||
				!isValidScore(st.Score) || !isValidScore(st.MaxScore) || st.Score > st.MaxScore+1e-9 {
				return errBadRequest("数据校验失败")
			}
		}
		for _, s := range pr.StudentSteps {
			if !noNul(s) || len([]rune(s)) > 4000 {
				return errBadRequest("数据校验失败")
			}
		}
	}
	return nil
}

// validateCompositeParts validates complete and pending part results (#100/#102 P0-1).
// Rejects ghost/duplicate parts, mismatched maxScores, and any scoring-invariant violation on scored or review parts.
func validateCompositeParts(
	candidateParts []grader.GradedPartResult,
	liveParts []grader.GradedPartResult,
	stdParts []grader.StandardPartItem,
) ([]grader.GradedPartResult, error) {
	if len(candidateParts) == 0 {
		return nil, errConflict("复合题不可清空小问明细")
	}
	expected := stdParts
	if len(expected) == 0 {
		for _, lp := range liveParts {
			expected = append(expected, grader.StandardPartItem{ID: lp.PartID, PartNo: lp.PartNo, MaxScore: lp.MaxScore})
		}
	}
	seen := make(map[string]bool, len(candidateParts))
	normed := make([]grader.GradedPartResult, 0, len(candidateParts))
	for _, pr := range candidateParts {
		ex, ok := grader.ResolvePart(expected, pr.PartID, pr.PartNo)
		if !ok {
			return nil, errConflict(fmt.Sprintf("复合题小问明细包含未知小问「%s」，请核对后重试", strings.TrimSpace(pr.PartNo)))
		}
		nk := normalizeQuestionNo(ex.PartNo)
		if seen[nk] {
			return nil, errConflict(fmt.Sprintf("复合题小问「%s」重复提交，请核对后重试", ex.PartNo))
		}
		seen[nk] = true
		if math.Abs(pr.MaxScore-ex.MaxScore) > 0.01 {
			return nil, errConflict(fmt.Sprintf("复合题小问「%s」满分(%g)与标准满分(%g)不一致", ex.PartNo, pr.MaxScore, ex.MaxScore))
		}
		if v := grader.ValidateScoreVerdictInvariant(pr.Verdict, pr.Score, ex.MaxScore); v != nil {
			return nil, errBadRequest(fmt.Sprintf("复合题小问「%s」计分不自洽：%s", ex.PartNo, v.Message))
		}
		if err := grader.ValidatePartScoring(pr); err != nil {
			return nil, errConflict(err.Error())
		}
		if pr.Score != nil || len(pr.StepScores) > 0 {
			matched, issues := grader.MatchStepScoresToRubric(ex.PartNo, pr.StepScores, ex.Rubric)
			if len(issues) > 0 {
				return nil, errConflict(issues[0])
			}
			pr.StepScores = matched
		}
		if ex.ID != "" {
			pr.PartID = ex.ID
		}
		pr.PartNo = ex.PartNo
		pr.MaxScore = ex.MaxScore
		if pr.StudentSteps == nil {
			pr.StudentSteps = []string{}
		}
		if pr.StepScores == nil {
			pr.StepScores = []grader.StepScoreItem{}
		}
		normed = append(normed, pr)
	}
	if len(seen) != len(expected) {
		return nil, errConflict(fmt.Sprintf("复合题小问明细不完整（仅覆盖 %d/%d 个小问），请核对全部小问", len(seen), len(expected)))
	}
	return normed, nil
}

// resolveSplitPartGrade computes and strictly validates score/verdict/status for a split result part (#100 P0-3).
func resolveSplitPartGrade(
	autoRegrade, isFirst bool,
	liveScore *float64,
	partScore *float64,
	partVerdict *string,
	partMax float64,
) (*float64, string, string, error) {
	if autoRegrade {
		return nil, "review", "regrading", nil
	}
	var score *float64
	if partScore != nil {
		sc := *partScore
		score = &sc
	} else if isFirst {
		base := 0.0
		if liveScore != nil {
			base = *liveScore
		}
		sc := math.Min(base, partMax)
		score = &sc
	}
	verdict := "review"
	if partVerdict != nil {
		verdict = *partVerdict
	} else if score != nil {
		if *score == partMax {
			verdict = "correct"
		} else if *score == 0 {
			verdict = "wrong"
		} else {
			verdict = "partial"
		}
	}
	if verdict == "review" && partScore == nil {
		score = nil
	}
	if inv := grader.ValidateScoreVerdictInvariant(verdict, score, partMax); inv != nil {
		return nil, "", "", errBadRequest("拆分题目判定与分值矛盾：" + inv.Message)
	}
	status := "ok"
	if verdict == "review" || score == nil {
		status = "needs_review"
	}
	return score, verdict, status, nil
}
