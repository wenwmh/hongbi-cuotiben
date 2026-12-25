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
	byID := make(map[string]StandardPartItem)
	byNorm := make(map[string]StandardPartItem)
	for _, p := range q.Parts {
		if p.ID != "" {
			byID[p.ID] = p
		}
		byNorm[NormalizeQuestionNo(p.PartNo)] = p
	}
	matchedKeys := make(map[string]bool)
	var issues []string
	normParts := make([]GradedPartResult, 0, len(next.PartResults))
	for _, pr := range next.PartResults {
		var sp StandardPartItem
		var ok bool
		if pr.PartID != "" {
			sp, ok = byID[pr.PartID]
		}
		if !ok {
			sp, ok = byNorm[NormalizeQuestionNo(pr.PartNo)]
		}
		if !ok {
			issues = append(issues, fmt.Sprintf("存在标准卷未定义的幽灵小问 %s", firstNonEmpty(pr.PartNo, "(空)")))
			normParts = append(normParts, pr)
			continue
		}
		sk := NormalizeQuestionNo(sp.PartNo)
		if matchedKeys[sk] {
			issues = append(issues, fmt.Sprintf("小问 %s 重复提交", sp.PartNo))
			normParts = append(normParts, pr)
			continue
		}
		matchedKeys[sk] = true
		if math.Abs(pr.MaxScore-sp.MaxScore) > 0.001 {
			issues = append(issues, fmt.Sprintf("小问 %s 满分(%g)与标准分值(%g)不一致", sp.PartNo, pr.MaxScore, sp.MaxScore))
		} else if pr.Score != nil && (*pr.Score < 0 || *pr.Score > sp.MaxScore) {
			issues = append(issues, fmt.Sprintf("小问 %s 得分(%g)超出标准满分(%g)", sp.PartNo, *pr.Score, sp.MaxScore))
		}
		if len(sp.Rubric) > 0 && !(pr.Score == nil && pr.Verdict == "review" && len(pr.StepScores) == 0) {
			ms, rErrs := MatchStepScoresToRubric(next.QuestionNo+sp.PartNo, pr.StepScores, sp.Rubric)
			if len(rErrs) > 0 {
				issues = append(issues, rErrs[0])
			} else {
				pr.StepScores = ms
			}
		}
		if sp.ID != "" {
			pr.PartID = sp.ID
		}
		pr.PartNo = sp.PartNo
		normParts = append(normParts, pr)
	}
	var missing []string
	for _, sp := range q.Parts {
		if !matchedKeys[NormalizeQuestionNo(sp.PartNo)] {
			missing = append(missing, sp.PartNo)
		}
	}
	if len(missing) > 0 {
		issues = append(issues, "遗漏标准小问："+strings.Join(missing, "、"))
	}
	next.PartResults = normParts
	if len(issues) > 0 {
		note := fmt.Sprintf("复合小问评分与标准不一致（%s），请人工核对", issues[0])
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
