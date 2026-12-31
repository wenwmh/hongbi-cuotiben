package grader

import (
	"fmt"
	"strings"
)

func isConclusionConfirmed(maxScore float64, basis ReadingOption) bool {
	if basis.EarnedScore == nil || !SameScore(*basis.EarnedScore, maxScore) || len(basis.StepScores) < 2 {
		return false
	}
	rat := basis.Rationale
	if (strings.Contains(rat, "结论") || strings.Contains(rat, "答案") || strings.Contains(rat, "结果")) &&
		(strings.Contains(rat, "一致") || strings.Contains(rat, "正确")) {
		return true
	}
	last := basis.StepScores[len(basis.StepScores)-1]
	return SameScore(last.Score, last.MaxScore) && strings.Contains(last.Note, "结论正确")
}

func buildDeductEarlyKeepConclusion(maxScore float64, basis ReadingOption, baseSteps []StepScoreItem) (namedOption, bool) {
	if len(baseSteps) < 2 {
		return namedOption{}, false
	}
	deductIdx := -1
	for i := 0; i < len(baseSteps)-1; i++ {
		if baseSteps[i].MaxScore > 0 {
			deductIdx = i
			break
		}
	}
	if deductIdx < 0 {
		return namedOption{}, false
	}
	steps := make([]StepScoreItem, len(baseSteps))
	var sum float64
	for i, s := range baseSteps {
		steps[i] = StepScoreItem{StepID: s.StepID, Step: s.Step, MaxScore: s.MaxScore}
		if i != deductIdx {
			steps[i].Score = s.MaxScore
			sum += s.MaxScore
		}
	}
	sum = RoundScore2(sum)
	if sum <= 0 || sum >= maxScore {
		return namedOption{}, false
	}
	last := steps[len(steps)-1]
	deducted := steps[deductIdx]
	total := sum
	return namedOption{
		label: "扣过程推导分，保留结论分",
		option: ReadingOption{
			Reading:     basis.Reading,
			Outcome:     "partial",
			EarnedScore: &total,
			Rationale: fmt.Sprintf("结论「%s」正确给 %g 分；「%s」推导不够严密，扣 %g 分。",
				strings.TrimSpace(last.Step), total, strings.TrimSpace(deducted.Step), deducted.MaxScore),
			StepScores: steps,
		},
	}, true
}

func progressiveStepOptions(maxScore float64, basis ReadingOption, e ReviewEvidence) []namedOption {
	if len(e.Parts) > 0 || maxScore <= 0 {
		return nil
	}
	baseSteps := stepBasis(basis.StepScores, e.Rubric)
	if len(baseSteps) < 2 {
		return nil
	}
	conclusionRight := isConclusionConfirmed(maxScore, basis)
	var out []namedOption
	if conclusionRight {
		if opt, ok := buildDeductEarlyKeepConclusion(maxScore, basis, baseSteps); ok {
			out = append(out, opt)
		}
	}

	for k := 1; k < len(baseSteps); k++ {
		steps := make([]StepScoreItem, len(baseSteps))
		var sum float64
		for i, s := range baseSteps {
			steps[i] = StepScoreItem{StepID: s.StepID, Step: s.Step, MaxScore: s.MaxScore}
			if i < k {
				steps[i].Score = s.MaxScore
				sum += s.MaxScore
			}
		}
		sum = RoundScore2(sum)
		if sum <= 0 || sum >= maxScore {
			continue
		}
		label := "给前序步骤分，扣后续分"
		rationale := fmt.Sprintf("「%s」达标给 %g 分；后续步骤未达采分要求。", strings.TrimSpace(steps[0].Step), sum)
		if k > 1 {
			label = fmt.Sprintf("前 %d 步达标给分", k)
			rationale = fmt.Sprintf("前 %d 个采分点达标（至「%s」），后续步骤未达要求。", k, TruncateRunes(strings.TrimSpace(steps[k-1].Step), 24))
		}
		total := sum
		out = append(out, namedOption{
			label: label,
			option: ReadingOption{
				Reading:     basis.Reading,
				Outcome:     "partial",
				EarnedScore: &total,
				Rationale:   rationale,
				StepScores:  steps,
			},
		})
	}
	return out
}
