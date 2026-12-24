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

// validateCompositeIncompleteParts validates a PATCH partResults payload containing >= 1 review/nil part (#100/#102 P0-1).
// Rejects ghost/duplicate parts, mismatched maxScores, and any scoring-invariant violation on scored or review parts.
func validateCompositeIncompleteParts(
	candidateParts []grader.GradedPartResult,
	liveParts []grader.GradedPartResult,
	stdParts []grader.StandardPartItem,
) ([]grader.GradedPartResult, error) {
	if len(candidateParts) == 0 {
		return nil, errConflict("复合题不可清空小问明细")
	}
	type expectedSpec struct {
		id       string
		partNo   string
		maxScore float64
	}
	var expected []expectedSpec
	if len(stdParts) > 0 {
		for _, sp := range stdParts {
			expected = append(expected, expectedSpec{id: sp.ID, partNo: sp.PartNo, maxScore: sp.MaxScore})
		}
	} else {
		for _, lp := range liveParts {
			expected = append(expected, expectedSpec{id: lp.PartID, partNo: lp.PartNo, maxScore: lp.MaxScore})
		}
	}
	byID := make(map[string]expectedSpec, len(expected))
	byNorm := make(map[string]expectedSpec, len(expected))
	for _, ex := range expected {
		if ex.id != "" {
			byID[ex.id] = ex
		}
		byNorm[normalizeQuestionNo(ex.partNo)] = ex
	}

	seen := make(map[string]bool, len(candidateParts))
	normed := make([]grader.GradedPartResult, 0, len(candidateParts))
	for _, pr := range candidateParts {
		var ex expectedSpec
		var ok bool
		if pr.PartID != "" {
			ex, ok = byID[pr.PartID]
		}
		if !ok {
			ex, ok = byNorm[normalizeQuestionNo(pr.PartNo)]
		}
		if !ok {
			return nil, errConflict(fmt.Sprintf("复合题小问明细包含未知小问「%s」，请核对后重试", strings.TrimSpace(pr.PartNo)))
		}
		nk := normalizeQuestionNo(ex.partNo)
		if seen[nk] {
			return nil, errConflict(fmt.Sprintf("复合题小问「%s」重复提交，请核对后重试", ex.partNo))
		}
		seen[nk] = true
		if math.Abs(pr.MaxScore-ex.maxScore) > 0.01 {
			return nil, errConflict(fmt.Sprintf("复合题小问「%s」满分(%g)与标准满分(%g)不一致", ex.partNo, pr.MaxScore, ex.maxScore))
		}
		if v := grader.ValidateScoreVerdictInvariant(pr.Verdict, pr.Score, ex.maxScore); v != nil {
			return nil, errBadRequest(fmt.Sprintf("复合题小问「%s」计分不自洽：%s", ex.partNo, v.Message))
		}
		if ex.id != "" {
			pr.PartID = ex.id
		}
		pr.PartNo = ex.partNo
		pr.MaxScore = ex.maxScore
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
