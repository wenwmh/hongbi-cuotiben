package grading

import (
	"context"
	"encoding/json"
	"math"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

type recheckAuditState struct {
	Hold        *string
	Evidence    []byte
	Status      *string
	Reason      *string
	PartResults []byte
}

func loadRecheckAuditTx(ctx context.Context, tx pgx.Tx, resultID string) (recheckAuditState, error) {
	var st recheckAuditState
	err := tx.QueryRow(ctx,
		`SELECT recheck_status, recheck_reason, recheck_part_results,review_hold,review_evidence FROM question_results WHERE id = $1`,
		resultID,
	).Scan(&st.Status, &st.Reason, &st.PartResults, &st.Hold, &st.Evidence)
	return st, err
}

func updateRecheckAuditTx(ctx context.Context, tx pgx.Tx, resultID string, st recheckAuditState) error {
	var partsParam any
	if !isNullJSON(st.PartResults) {
		partsParam = st.PartResults
	}
	_, err := tx.Exec(ctx,
		`UPDATE question_results SET recheck_status = $2, recheck_reason = $3, recheck_part_results = $4,review_hold=$5,review_evidence=$6 WHERE id = $1`,
		resultID, st.Status, st.Reason, partsParam, st.Hold, st.Evidence,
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
	rows, err := pool.Query(ctx, `SELECT id, grading_anomalies, grading_anomalies_version FROM submissions WHERE id = ANY($1::text[])`, ids)
	if err != nil {
		return
	}
	defer rows.Close()
	type anomalySnap struct {
		raw     json.RawMessage
		version *string
	}
	byID := make(map[string]anomalySnap, len(ids))
	for rows.Next() {
		var id string
		var raw []byte
		var ver *string
		if rows.Scan(&id, &raw, &ver) == nil {
			var snap anomalySnap
			if !isNullJSON(raw) {
				snap.raw = json.RawMessage(raw)
			}
			if ver != nil && strings.TrimSpace(*ver) != "" {
				snap.version = ver
			}
			if len(snap.raw) > 0 || snap.version != nil {
				byID[id] = snap
			}
		}
	}
	for i := range views {
		if snap, ok := byID[views[i].ID]; ok {
			views[i].GradingAnomalies = snap.raw
			views[i].GradingAnomaliesVersion = snap.version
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
	if len(stdParts) == 0 {
		for _, lp := range liveParts {
			stdParts = append(stdParts, grader.StandardPartItem{ID: lp.PartID, PartNo: lp.PartNo, MaxScore: lp.MaxScore})
		}
	}
	normed, err := grader.NormalizeParts(candidateParts, stdParts)
	if err != nil {
		return nil, errConflict(err.Error())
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
