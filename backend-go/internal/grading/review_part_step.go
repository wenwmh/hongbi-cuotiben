package grading

import "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"

type partStepUpdate struct {
	PartID string   `json:"partId"`
	PartNo string   `json:"partNo"`
	StepID string   `json:"stepId"`
	Score  *float64 `json:"score"`
}

func (u partStepUpdate) apply(parts []grader.GradedPartResult) ([]grader.GradedPartResult, error) {
	for i, p := range parts {
		if (u.PartID != "" && u.PartID != p.PartID) || (u.PartNo != "" && normalizeQuestionNo(u.PartNo) != normalizeQuestionNo(p.PartNo)) {
			continue
		}
		var sum float64
		found := false
		for j, step := range p.StepScores {
			if step.StepID == u.StepID {
				if *u.Score > step.MaxScore {
					return nil, errBadRequest("步骤得分不得大于步骤满分")
				}
				p.StepScores[j].Score = *u.Score
				found = true
			}
			sum += p.StepScores[j].Score
		}
		if !found {
			break
		}
		sum = round2(sum)
		p.Score = &sum
		p.Verdict = "partial"
		if sum == p.MaxScore {
			p.Verdict = "correct"
			p.ErrorTag = nil
		} else if sum == 0 {
			p.Verdict = "wrong"
		}
		parts[i] = p
		return parts, nil
	}
	return nil, errConflict("小问或采分点已变更，请刷新核对")
}
