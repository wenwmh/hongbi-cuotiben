package grader

import (
	"fmt"
	"log/slog"
	"math"
	"strings"
)

func CheckStandard(row GradedQuestion, q *StandardItem) GradedQuestion {
	return CheckStandardWithFallbackMax(row, q, nil)
}

// CheckStandardWithFallbackMax validates score bounds (using q.MaxScore when q != nil, else fallbackMax when provided)
// while passing the true standard pointer q (nil when unbound!) into EnforceSafetyGates.
func CheckStandardWithFallbackMax(row GradedQuestion, q *StandardItem, fallbackMax *float64) GradedQuestion {
	next := row
	var expMax *float64
	if q != nil {
		m := q.MaxScore
		expMax = &m
	} else if fallbackMax != nil {
		expMax = fallbackMax
	}
	if expMax != nil && (next.MaxScore != *expMax || (next.Score != nil && (*next.Score < 0 || *next.Score > *expMax))) {
		note := fmt.Sprintf("AI 返回 %s/%g，与标准满分 %g 不符，请人工核对", fmtScore(next.Score), next.MaxScore, *expMax)
		next.MaxScore, next.Score, next.Verdict, next.Status = *expMax, nil, "review", "needs_review"
		if next.HardGateReason == "" {
			next.HardGateReason = "score_bounds_mismatch"
		}
		next.Comment = joinNonEmptyLines(next.Comment, note)
	} else if next.MaxScore < 0 || next.MaxScore > MaxScoreLimit ||
		(next.Score != nil && (*next.Score < 0 || *next.Score > next.MaxScore || *next.Score > MaxScoreLimit)) {
		note := fmt.Sprintf("得分(%s/%g)异常，请人工核对", fmtScore(next.Score), next.MaxScore)
		next.MaxScore = math.Min(MaxScoreLimit, math.Max(0, next.MaxScore))
		next.Score, next.Verdict, next.Status = nil, "review", "needs_review"
		if next.HardGateReason == "" {
			next.HardGateReason = "score_bounds_mismatch"
		}
		next.Comment = joinNonEmptyLines(next.Comment, note)
	}
	if q != nil && len(q.Rubric) > 0 {
		matched, errs := MatchStepScoresToRubric(next.QuestionNo, next.StepScores, q.Rubric)
		if len(errs) > 0 {
			slog.Warn("grading rubric mismatch", "question", next.QuestionNo, "errors", len(errs))
			next.Status = "needs_review"
			if next.HardGateReason == "" {
				next.HardGateReason = "rubric_mismatch"
			}
		} else {
			next.StepScores = matched
		}
	}
	if q != nil && len(q.Parts) > 0 {
		next = checkCompositeParts(next, q)
	}
	next = EnforceGradedQuestionInvariants(next)
	next = EnforceSafetyGates(next, q)
	return next
}

func checkCompositeParts(next GradedQuestion, q *StandardItem) GradedQuestion {
	if len(next.PartResults) == 0 {
		note := fmt.Sprintf("本题为复合大题（共 %d 个小问），但模型未返回各小问明细，请人工核对", len(q.Parts))
		next.Status = "needs_review"
		if next.HardGateReason == "" {
			next.HardGateReason = "missing_part_results"
		}
		if !strings.Contains(next.Comment, note) {
			next.Comment = joinNonEmptyLines(next.Comment, note)
		}
		return next
	}
	parts, err := NormalizeParts(next.PartResults, q.Parts)
	if err == nil {
		next.PartResults = parts
	} else {
		slog.Warn("grading part validation failed", "question", next.QuestionNo)
		// Ghost/duplicate/missing/out-of-range sub-parts must NEVER inflate submission totals (#98 P1-5).
		next.Score = nil
		next.Verdict = "review"
		next.Status = "needs_review"
		if next.HardGateReason == "" {
			next.HardGateReason = "invalid_part_results"
		}
	}
	return next
}
