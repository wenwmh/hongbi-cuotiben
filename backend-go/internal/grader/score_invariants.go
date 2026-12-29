package grader

import (
	"fmt"
	"math"
	"strings"
)

// ScoreInvariantViolation describes a contradiction between verdict, score, maxScore, or composite parts.
type ScoreInvariantViolation struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// GradingAnomaly records auditable model outputs rejected or flagged during formal-paper reconciliation (#98).
type GradingAnomaly struct {
	Kind       string   `json:"kind"` // "unknown_question_no" | "duplicate_question_no" | "composite_flat_mixed"
	QuestionNo string   `json:"questionNo"`
	Score      *float64 `json:"score,omitempty"`
	MaxScore   float64  `json:"maxScore,omitempty"`
	Verdict    string   `json:"verdict,omitempty"`
	Detail     string   `json:"detail"`
}

func normalizeScoreVerdict(verdict string) string {
	v := strings.TrimSpace(verdict)
	if v == "incorrect" {
		return "wrong"
	}
	return v
}

// ValidateScoreVerdictInvariant enforces the single-source scoring invariant across primary grading,
// recheck, and teacher adoption/override (#100):
//   - maxScore must be finite and in [0, MaxScoreLimit]
//   - score (when non-nil) must be finite and in [0, maxScore]
//   - verdict=="review" <=> score==nil
//   - verdict=="correct" => score == maxScore (never 0/5 marked correct)
//   - verdict=="wrong"|"incorrect"|"blank" => score == 0 (never full-score or positive marked wrong/incorrect)
//   - verdict=="partial" => 0 < score < maxScore for scored work, 0/0 for mastery
func ValidateScoreVerdictInvariant(verdict string, score *float64, maxScore float64) *ScoreInvariantViolation {
	if math.IsNaN(maxScore) || math.IsInf(maxScore, 0) || maxScore < 0 || maxScore > MaxScoreLimit {
		return &ScoreInvariantViolation{
			Code:    "max_score_invalid",
			Message: fmt.Sprintf("满分(%g)非法", maxScore),
		}
	}
	v := normalizeScoreVerdict(verdict)
	if !reValidVerdict[v] {
		return &ScoreInvariantViolation{
			Code:    "invalid_verdict",
			Message: fmt.Sprintf("判定(%q)非法", verdict),
		}
	}
	if score != nil {
		if math.IsNaN(*score) || math.IsInf(*score, 0) {
			return &ScoreInvariantViolation{
				Code:    "score_nan_or_inf",
				Message: "得分不是有效数字",
			}
		}
		if (maxScore == 0 && *score != 0) || *score < -1e-9 || *score > MaxScoreLimit || *score > maxScore+1e-9 {
			return &ScoreInvariantViolation{
				Code:    "score_out_of_range",
				Message: fmt.Sprintf("得分(%g)超出 [0, %g] 合法范围", *score, maxScore),
			}
		}
	}
	if (score == nil) != (v == "review") {
		return &ScoreInvariantViolation{
			Code:    "review_score_mismatch",
			Message: fmt.Sprintf("判定(%s)与得分(%s)不自洽：review 必须无数值分，明确判定必须有数值分", verdict, fmtScore(score)),
		}
	}
	if score == nil || maxScore == 0 {
		return nil
	}
	scVal := *score
	switch v {
	case "correct":
		if math.Abs(scVal-maxScore) > 1e-6 {
			return &ScoreInvariantViolation{
				Code:    "correct_not_full_score",
				Message: fmt.Sprintf("判定为 correct 但得分(%g)不等于满分(%g)", scVal, maxScore),
			}
		}
	case "wrong", "blank":
		if maxScore > 1e-9 && scVal >= maxScore-1e-6 {
			return &ScoreInvariantViolation{
				Code:    "incorrect_full_score",
				Message: fmt.Sprintf("判定为 %s 但得分(%g)达到或超过满分(%g)", verdict, scVal, maxScore),
			}
		}
		if scVal > 1e-9 {
			return &ScoreInvariantViolation{
				Code:    "wrong_nonzero_score",
				Message: fmt.Sprintf("判定为 %s 时得分必须为 0（当前为 %g）", verdict, scVal),
			}
		}
	case "partial":
		if !(maxScore > 1e-9 && scVal > 1e-9 && scVal < maxScore-1e-6) {
			return &ScoreInvariantViolation{
				Code:    "partial_boundary_score",
				Message: fmt.Sprintf("判定为 partial 时得分(%g)必须严格介于 0 与满分(%g)之间", scVal, maxScore),
			}
		}
	}
	return nil
}

// Zero totals cannot establish that the parent agrees with its finalized parts.
func masteryPartMismatch(verdict string, maxScore float64, parts []GradedPartResult) *ScoreInvariantViolation {
	if maxScore != 0 || normalizeScoreVerdict(verdict) == AggregatePartVerdict(parts, 0, 0) {
		return nil
	}
	return &ScoreInvariantViolation{
		Code:    "part_mastery_mismatch",
		Message: "整题的掌握情况与各小问判定不一致，请核对",
	}
}

// ValidateCompositePartResultsInvariant checks the child grades, score sum and mastery verdict.
func ValidateCompositePartResultsInvariant(parentVerdict string, parentScore *float64, parentMax float64, parts []GradedPartResult) []ScoreInvariantViolation {
	var violations []ScoreInvariantViolation
	if v := ValidateScoreVerdictInvariant(parentVerdict, parentScore, parentMax); v != nil {
		violations = append(violations, *v)
	}
	if len(parts) == 0 {
		return violations
	}
	if _, err := NormalizeParts(parts, nil); err != nil {
		violations = append(violations, ScoreInvariantViolation{Code: "part_detail_invalid", Message: err.Error()})
	}
	allScored := true
	anyReview := false
	var partSumCents int64
	for _, pr := range parts {
		label := firstNonEmpty(pr.PartNo, pr.PartID, "(未命名小问)")
		if pr.Score == nil || strings.TrimSpace(pr.Verdict) == "review" {
			allScored = false
			anyReview = true
			if (pr.Score == nil) != (strings.TrimSpace(pr.Verdict) == "review") {
				violations = append(violations, ScoreInvariantViolation{
					Code:    "part_invariant_violation",
					Message: fmt.Sprintf("小问 %s 判定(%s)与得分(%s)不自洽", label, pr.Verdict, fmtScore(pr.Score)),
				})
			}
			continue
		}
		if pv := ValidateScoreVerdictInvariant(pr.Verdict, pr.Score, pr.MaxScore); pv != nil {
			violations = append(violations, ScoreInvariantViolation{
				Code:    "part_invariant_violation",
				Message: fmt.Sprintf("小问 %s %s", label, pv.Message),
			})
		}
		partSumCents += ToScoreCents(*pr.Score)
	}
	if anyReview && (parentScore != nil || strings.TrimSpace(parentVerdict) != "review") {
		violations = append(violations, ScoreInvariantViolation{
			Code:    "part_incomplete_review",
			Message: "存在待核或未给分的小问，母题不可汇总为确定成绩",
		})
	}
	if allScored && parentScore != nil {
		if v := masteryPartMismatch(parentVerdict, parentMax, parts); v != nil {
			violations = append(violations, *v)
		}
		sumVal := float64(partSumCents) / 100.0
		if ToScoreCents(*parentScore) != partSumCents {
			violations = append(violations, ScoreInvariantViolation{
				Code:    "part_score_sum_mismatch",
				Message: fmt.Sprintf("母题总分(%g)与各小问得分之和(%g)不一致", *parentScore, RoundScore2(sumVal)),
			})
		}
	}
	return violations
}

// EnforceGradedQuestionInvariants checks parent and per-part scoring invariants on a GradedQuestion.
// Any violation preserves raw model fields in an auditable comment and forces needs_review / review (#100, #102).
func EnforceGradedQuestionInvariants(row GradedQuestion) GradedQuestion {
	next := row
	var reasons []string

	// Check each composite child part first while preserving raw values in comment for audit.
	anyChildReview := false
	if len(next.PartResults) > 0 {
		if _, err := NormalizeParts(next.PartResults, nil); err != nil {
			reasons = append(reasons, "小问评分明细需要核对")
		}
		updatedParts := make([]GradedPartResult, len(next.PartResults))
		copy(updatedParts, next.PartResults)
		for i := range updatedParts {
			pr := &updatedParts[i]
			label := firstNonEmpty(pr.PartNo, pr.PartID, fmt.Sprintf("#%d", i+1))
			if pv := ValidateScoreVerdictInvariant(pr.Verdict, pr.Score, pr.MaxScore); pv != nil {
				rawNote := fmt.Sprintf("小问 %s 计分不自洽（原始 %s %s/%g：%s），已强转待核",
					label, pr.Verdict, fmtScore(pr.Score), pr.MaxScore, pv.Message)
				reasons = append(reasons, rawNote)
				if !strings.Contains(pr.Comment, rawNote) {
					pr.Comment = joinNonEmptyLines(pr.Comment, rawNote)
				}
				pr.Verdict = "review"
				pr.Score = nil
				anyChildReview = true
				continue
			}
			if pr.Score == nil || pr.Verdict == "review" {
				anyChildReview = true
			}
		}
		next.PartResults = updatedParts
	}

	if v := ValidateScoreVerdictInvariant(next.Verdict, next.Score, next.MaxScore); v != nil {
		reasons = append(reasons, fmt.Sprintf("主审计分不自洽（原始 %s %s/%g：%s），已强转人工待核",
			next.Verdict, fmtScore(next.Score), next.MaxScore, v.Message))
	} else if anyChildReview && (next.Score != nil || next.Verdict != "review" || next.Status != "needs_review") {
		reasons = append(reasons, fmt.Sprintf("复合题存在未判分或待核小问（原始母题 %s %s/%g），已强转人工待核",
			next.Verdict, fmtScore(next.Score), next.MaxScore))
	} else if len(next.PartResults) > 0 && !anyChildReview && next.Score != nil {
		if v := masteryPartMismatch(next.Verdict, next.MaxScore, next.PartResults); v != nil {
			reasons = append(reasons, v.Message)
		}
		var sumCents int64
		for _, pr := range next.PartResults {
			sumCents += ToScoreCents(*pr.Score)
		}
		sumVal := float64(sumCents) / 100.0
		if ToScoreCents(*next.Score) != sumCents {
			reasons = append(reasons, fmt.Sprintf("复合题母题总分(%g)与各小问得分之和(%g)不一致（原始判定 %s），已强转人工待核",
				*next.Score, RoundScore2(sumVal), next.Verdict))
		}
	}

	if len(reasons) > 0 {
		next.Score = nil
		next.Verdict = "review"
		next.Status = "needs_review"
		for _, note := range reasons {
			if !strings.Contains(next.Comment, note) {
				next.Comment = joinNonEmptyLines(next.Comment, note)
			}
		}
	}
	if next.Verdict == "review" || next.Score == nil {
		next.Status = "needs_review"
	}
	return next
}

// FormatGradingAnomaliesWarning builds a concise teacher-facing warning from formal-paper grading anomalies.
func FormatGradingAnomaliesWarning(anomalies []GradingAnomaly) string {
	if len(anomalies) == 0 {
		return ""
	}
	parts := make([]string, 0, min(len(anomalies), 5))
	for i, a := range anomalies {
		if i >= 5 {
			parts = append(parts, fmt.Sprintf("等共 %d 项", len(anomalies)))
			break
		}
		if a.Score != nil {
			parts = append(parts, fmt.Sprintf("第%s题(%g/%g)", a.QuestionNo, *a.Score, a.MaxScore))
		} else {
			parts = append(parts, fmt.Sprintf("第%s题", a.QuestionNo))
		}
	}
	return fmt.Sprintf("正式试卷批改已拦截标准题号之外或重复混报的异常结果（%s），未计入总分与错题池，请人工核对", strings.Join(parts, "、"))
}
