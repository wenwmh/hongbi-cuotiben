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

func singleUncertainCompositePart(parts []GradedPartResult) *GradedPartResult {
	if len(parts) < 2 {
		return nil
	}
	var target *GradedPartResult
	settled := 0
	for i := range parts {
		p := &parts[i]
		uncertain := p.Score == nil || p.Verdict == "review" || p.Verdict == "partial" ||
			(p.MaxScore > 0 && !SameScore(*p.Score, p.MaxScore) && *p.Score > 0)
		if uncertain {
			if target != nil {
				return nil
			}
			target = p
		} else {
			settled++
		}
	}
	if settled == 0 {
		return nil
	}
	return target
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

func targetedCompositeOptions(maxScore float64, basis, primary, blind ReadingOption, e ReviewEvidence) []namedOption {
	if len(e.Parts) < 2 || len(basis.PartScores) == 0 {
		return nil
	}
	priorByNo := map[string]GradedPartResult{}
	for _, p := range basis.PartScores {
		priorByNo[NormalizeQuestionNo(p.PartNo)] = p
	}
	primaryByNo := map[string]GradedPartResult{}
	for _, p := range primary.PartScores {
		primaryByNo[NormalizeQuestionNo(p.PartNo)] = p
	}
	blindByNo := map[string]GradedPartResult{}
	for _, p := range blind.PartScores {
		blindByNo[NormalizeQuestionNo(p.PartNo)] = p
	}
	hasTwoSided := len(primaryByNo) > 0 && len(blindByNo) > 0
	focusSet := make(map[string]bool, len(e.FocusPartNos))
	for _, fn := range e.FocusPartNos {
		if k := NormalizeQuestionNo(fn); k != "" {
			focusSet[k] = true
		}
	}
	var uncertainIdx, settledIdx, wrongIdx []int
	for i, sp := range e.Parts {
		normPart := NormalizeQuestionNo(sp.PartNo)
		prior, ok := priorByNo[normPart]
		pPart, hasP := primaryByNo[normPart]
		bPart, hasB := blindByNo[normPart]
		twoSidedDisagree := hasTwoSided && (!hasP || !hasB || !sameOptScore(pPart.Score, bPart.Score) || pPart.Verdict != bPart.Verdict)
		if len(focusSet) > 0 {
			if focusSet[normPart] || twoSidedDisagree {
				uncertainIdx = append(uncertainIdx, i)
			} else {
				settledIdx = append(settledIdx, i)
			}
			continue
		}
		if twoSidedDisagree || !ok || prior.Score == nil || prior.Verdict == "review" || prior.Verdict == "partial" ||
			(sp.MaxScore > 0 && !SameScore(*prior.Score, sp.MaxScore) && *prior.Score > 0) {
			uncertainIdx = append(uncertainIdx, i)
		} else {
			if prior.Verdict == "wrong" {
				wrongIdx = append(wrongIdx, i)
			}
			settledIdx = append(settledIdx, i)
		}
	}
	// If a composite item was recalled on a "wrong" sub-part while sibling sub-parts are settled "correct",
	// target only the wrong sub-part(s) instead of falling through to ladderOption and wiping settled parts.
	if len(uncertainIdx) == 0 && len(wrongIdx) > 0 && len(wrongIdx) < len(e.Parts) {
		uncertainIdx = wrongIdx
		settledIdx = settledIdx[:0]
		wrongSet := make(map[int]bool, len(wrongIdx))
		for _, wi := range wrongIdx {
			wrongSet[wi] = true
		}
		for i := range e.Parts {
			if !wrongSet[i] {
				settledIdx = append(settledIdx, i)
			}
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
				if len(parts[i].StepScores) > 0 {
					parts[i].StepScores = append([]StepScoreItem(nil), parts[i].StepScores...)
				} else {
					parts[i].StepScores = stepBasis(nil, sp.Rubric)
				}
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
			label: fmt.Sprintf("%s %s", targetDesc, modeTitle),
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
