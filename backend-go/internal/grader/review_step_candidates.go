package grader

import (
	"fmt"
	"math"
	"strings"
)

type namedOption struct {
	label  string
	option ReadingOption
}

func clonePartWithMode(sp StandardPartItem, prior *GradedPartResult, mode string) (GradedPartResult, bool) {
	p := GradedPartResult{PartID: sp.ID, PartNo: sp.PartNo, MaxScore: sp.MaxScore}
	if prior != nil {
		p.StudentAnswerLatex, p.StudentSteps = prior.StudentAnswerLatex, prior.StudentSteps
		p.StepScores = append([]StepScoreItem(nil), prior.StepScores...)
	}
	p.StepScores = stepBasis(p.StepScores, sp.Rubric)
	if sp.MaxScore == 0 {
		if mode != "correct" && mode != "partial" && mode != "wrong" {
			return p, false
		}
		zero := 0.0
		p.Score, p.Verdict = &zero, mode
		return p, true
	}
	var score float64
	if len(p.StepScores) > 0 {
		switch mode {
		case "correct":
			for i := range p.StepScores {
				p.StepScores[i].Score, p.StepScores[i].Note = p.StepScores[i].MaxScore, ""
				score += p.StepScores[i].Score
			}
		case "wrong":
			for i := range p.StepScores {
				p.StepScores[i].Score, p.StepScores[i].Note = 0, ""
			}
			score = 0
		case "partial":
			if len(p.StepScores) < 2 {
				return p, false
			}
			for i := range p.StepScores {
				if i == 0 {
					p.StepScores[i].Score = p.StepScores[i].MaxScore
				} else {
					p.StepScores[i].Score = 0
				}
				p.StepScores[i].Note = ""
				score += p.StepScores[i].Score
			}
		default:
			return p, false
		}
	} else {
		switch mode {
		case "correct":
			score = sp.MaxScore
		case "wrong":
			score = 0
		case "partial":
			half := RoundScore2(sp.MaxScore / 2)
			if half <= 0 || half >= sp.MaxScore || math.Abs(half*2-math.Round(half*2)) > 1e-6 {
				return p, false
			}
			score = half
		default:
			return p, false
		}
	}
	score = RoundScore2(score)
	p.Score = &score
	switch {
	case SameScore(score, sp.MaxScore):
		p.Verdict = "correct"
	case score == 0:
		p.Verdict = "wrong"
	default:
		p.Verdict = "partial"
	}
	return p, true
}

func targetedCompositeOptions(maxScore float64, basis ReadingOption, e ReviewEvidence) []namedOption {
	if len(e.Parts) < 2 || len(basis.PartScores) == 0 {
		return nil
	}
	priorByNo := map[string]GradedPartResult{}
	for _, p := range basis.PartScores {
		priorByNo[NormalizeQuestionNo(p.PartNo)] = p
	}
	var uncertainIdx, settledIdx []int
	for i, sp := range e.Parts {
		prior, ok := priorByNo[NormalizeQuestionNo(sp.PartNo)]
		if !ok || prior.Score == nil || prior.Verdict == "review" || prior.Verdict == "partial" ||
			(sp.MaxScore > 0 && !SameScore(*prior.Score, sp.MaxScore) && *prior.Score > 0) {
			uncertainIdx = append(uncertainIdx, i)
		} else {
			settledIdx = append(settledIdx, i)
		}
	}
	if len(settledIdx) == 0 || len(uncertainIdx) == 0 {
		return nil
	}
	buildForMode := func(mode, modeTitle, reasonSuffix string) (namedOption, bool) {
		parts := make([]GradedPartResult, len(e.Parts))
		var total float64
		var changedNos []string
		for i, sp := range e.Parts {
			prior, hasPrior := priorByNo[NormalizeQuestionNo(sp.PartNo)]
			var pPtr *GradedPartResult
			if hasPrior {
				cp := prior
				pPtr = &cp
			}
			isTarget := false
			for _, idx := range uncertainIdx {
				if idx == i {
					isTarget = true
					break
				}
			}
			if !isTarget && pPtr != nil && pPtr.Score != nil && pPtr.Verdict != "review" {
				parts[i] = *pPtr
				parts[i].StepScores = stepBasis(parts[i].StepScores, sp.Rubric)
				total += *parts[i].Score
				continue
			}
			nextPart, ok := clonePartWithMode(sp, pPtr, mode)
			if !ok {
				return namedOption{}, false
			}
			parts[i] = nextPart
			total += *nextPart.Score
			changedNos = append(changedNos, sp.PartNo)
		}
		total = RoundScore2(total)
		verdict := AggregatePartVerdict(parts, total, maxScore)
		targetDesc := "存疑小问"
		if len(changedNos) == 1 {
			targetDesc = "小问 " + changedNos[0]
		} else if len(changedNos) <= 3 {
			targetDesc = "小问 " + strings.Join(changedNos, "、")
		}
		return namedOption{
			label: fmt.Sprintf("%s%s", targetDesc, modeTitle),
			option: ReadingOption{
				Reading:     basis.Reading,
				Outcome:     verdict,
				EarnedScore: &total,
				Rationale:   fmt.Sprintf("%s%s，其余已定小问保持原判。", targetDesc, reasonSuffix),
				PartScores:  parts,
			},
		}, true
	}

	var out []namedOption
	for _, spec := range []struct{ mode, title, reason string }{
		{"partial", "判半对/部分分", "给部分分（或判半对）"},
		{"correct", "判正确", "按达标判对"},
		{"wrong", "判错误", "按依据不足不给分"},
	} {
		if opt, ok := buildForMode(spec.mode, spec.title, spec.reason); ok {
			out = append(out, opt)
		}
	}
	return out
}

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
	// Deduct the first non-zero derivation/condition step while preserving the final conclusion step.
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
