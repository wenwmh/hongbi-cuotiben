package grader

import (
	"fmt"
	"math"
	"strings"
)

func CheckStandard(row GradedQuestion, q *StandardItem) GradedQuestion {
	next := row
	if q != nil && (next.MaxScore != q.MaxScore || (next.Score != nil && (*next.Score < 0 || *next.Score > q.MaxScore))) {
		note := fmt.Sprintf("AI 返回 %s/%g，与标准满分 %g 不符，请人工核对", fmtScore(next.Score), next.MaxScore, q.MaxScore)
		next.MaxScore, next.Score, next.Verdict, next.Status = q.MaxScore, nil, "review", "needs_review"
		next.Comment = joinNonEmptyLines(next.Comment, note)
	} else if next.MaxScore < 0 || next.MaxScore > MaxScoreLimit ||
		(next.Score != nil && (*next.Score < 0 || *next.Score > next.MaxScore || *next.Score > MaxScoreLimit)) {
		note := fmt.Sprintf("得分(%s/%g)异常，请人工核对", fmtScore(next.Score), next.MaxScore)
		next.MaxScore = math.Min(MaxScoreLimit, math.Max(0, next.MaxScore))
		next.Score, next.Verdict, next.Status = nil, "review", "needs_review"
		next.Comment = joinNonEmptyLines(next.Comment, note)
	}
	if q != nil && len(q.Rubric) > 0 {
		matched, errs := MatchStepScoresToRubric(next.QuestionNo, next.StepScores, q.Rubric)
		if len(errs) > 0 {
			note := fmt.Sprintf("过程采分点与最新标准 rubric 不一致（%s），已保留步骤证据，请人工核对", errs[0])
			next.Status = "needs_review"
			if !strings.Contains(next.Comment, note) {
				next.Comment = joinNonEmptyLines(next.Comment, note)
			}
		} else {
			next.StepScores = matched
		}
	}
	if q != nil && len(q.Parts) > 0 {
		next = checkCompositeParts(next, q)
	}
	next = EnforceGradedQuestionInvariants(next)
	return next
}

func checkCompositeParts(next GradedQuestion, q *StandardItem) GradedQuestion {
	if len(next.PartResults) == 0 {
		note := fmt.Sprintf("本题为复合大题（共 %d 个小问），但模型未返回各小问明细，请人工核对", len(q.Parts))
		next.Status = "needs_review"
		if !strings.Contains(next.Comment, note) {
			next.Comment = joinNonEmptyLines(next.Comment, note)
		}
		return next
	}
	parts, err := NormalizeParts(next.PartResults, q.Parts)
	if err == nil {
		next.PartResults = parts
	} else {
		note := fmt.Sprintf("复合小问评分与标准不一致（%s），请人工核对", err)
		// Ghost/duplicate/missing/out-of-range sub-parts must NEVER inflate submission totals (#98 P1-5).
		next.Score = nil
		next.Verdict = "review"
		next.Status = "needs_review"
		if !strings.Contains(next.Comment, note) {
			next.Comment = joinNonEmptyLines(next.Comment, note)
		}
	}
	return next
}
