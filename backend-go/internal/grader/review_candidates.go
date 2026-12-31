package grader

import (
	"fmt"
	"math"
	"strings"
)

type ReviewCandidate struct {
	Key   string `json:"key"`
	Label string `json:"label"`
	ReadingOption
}

// BuildReviewCandidates is used on both the read path and the locked decision
// path. Stable keys always refer to the same evidence for a given row version.
func BuildReviewCandidates(maxScore float64, primary, blind ReadingOption, e ReviewEvidence) []ReviewCandidate {
	result := []ReviewCandidate{}
	used := map[string]bool{}
	add := func(key, label string, a ReadingOption) bool {
		if len(result) >= 4 || used[key] || a.Validate(maxScore, e.Rubric, e.Parts) != nil {
			return false
		}
		for _, old := range result {
			if old.SameGrade(a) {
				return false
			}
		}
		a.Rationale = TruncateRunes(a.Rationale, 500)
		result = append(result, ReviewCandidate{key, label, a})
		used[key] = true
		return true
	}
	addNext := func(label string, a ReadingOption) bool {
		for _, key := range []string{"alternate_2", "alternate_3", "alternate"} {
			if add(key, label, a) {
				return true
			}
		}
		return false
	}
	if len(e.Parts) == 0 {
		parts := primary.PartScores
		if len(parts) == 0 {
			parts = blind.PartScores
		}
		for _, part := range parts {
			e.Parts = append(e.Parts, StandardPartItem{ID: part.PartID, PartNo: part.PartNo, MaxScore: part.MaxScore})
		}
	}
	add("primary", "采纳初审", primary)
	add("alternate", "采纳独立复核", blind)
	for i, a := range e.Alternatives {
		if i >= 2 {
			break
		}
		add(fmt.Sprintf("alternate_%d", i+2), fmt.Sprintf("备选判法 %d", i+1), a)
	}
	singleConfirmed := len(result) == 1 && primary.SameGrade(blind) && !e.HasIssues && e.Reason == "" && e.QuestionToTeacher == ""
	if singleConfirmed {
		return result
	}
	// Keep two-sided same-score reading/step-swap pairs minimal unless they split
	// across distinct totals (e.g. full vs zero) where intermediate credit helps.
	if len(result) >= 2 && primary.EarnedScore != nil && blind.EarnedScore != nil && sameOptScore(primary.EarnedScore, blind.EarnedScore) {
		return result
	}
	// Never invent a reading. Synthesize structured, invariant-valid teacher choices
	// around the uncertain subquestions or rubric steps.
	basis := primary
	if blind.EarnedScore != nil || (primary.Reading == "" && blind.Reading != "") {
		basis = blind
	}
	if basis.Reading == "" {
		basis.Reading = firstNonEmpty(primary.Reading, blind.Reading)
	}
	if len(basis.StepScores) == 0 {
		basis.StepScores = primary.StepScores
		if len(basis.StepScores) == 0 {
			basis.StepScores = blind.StepScores
		}
	}
	if len(basis.PartScores) == 0 {
		basis.PartScores = primary.PartScores
		if len(basis.PartScores) == 0 {
			basis.PartScores = blind.PartScores
		}
	}

	// 1. Composite multi-part questions: preserve already-settled subquestions and
	// offer targeted choices on the uncertain/partial subquestion(s) first.
	for _, opt := range targetedCompositeOptions(maxScore, basis, e) {
		if len(result) >= 4 {
			return result
		}
		addNext(opt.label, opt.option)
	}

	// 2. Multi-step rubric questions: offer cumulative / partial step options so
	// teachers aren't forced into an all-or-nothing binary on multi-step work.
	for _, opt := range progressiveStepOptions(maxScore, basis, e) {
		if len(result) >= 4 {
			return result
		}
		addNext(opt.label, opt.option)
	}

	// 3. Standard ladder fallback (partial -> full -> zero -> half-credit).
	for _, level := range []struct{ mode, label string }{
		{"partial", "关键步骤部分给分"}, {"correct", "符合全部要求"}, {"wrong", "未达到采分要求"}, {"half", "部分过程或结论给分"},
	} {
		if len(result) >= 4 {
			break
		}
		a, ok := ladderOption(maxScore, basis, e, level.mode)
		if !ok {
			continue
		}
		addNext(level.label, a)
	}
	return result
}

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

func progressiveStepOptions(maxScore float64, basis ReadingOption, e ReviewEvidence) []namedOption {
	if len(e.Parts) > 0 || maxScore <= 0 {
		return nil
	}
	baseSteps := stepBasis(basis.StepScores, e.Rubric)
	if len(baseSteps) < 2 {
		return nil
	}
	var out []namedOption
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
		label := "关键步骤部分给分"
		rationale := fmt.Sprintf("若仅「%s」成立，其余采分点均未达到要求。", strings.TrimSpace(steps[0].Step))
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

func stepBasis(existing []StepScoreItem, rubric []RubricItem) []StepScoreItem {
	if len(rubric) == 0 {
		return append([]StepScoreItem(nil), existing...)
	}
	out := make([]StepScoreItem, len(rubric))
	for i, r := range rubric {
		out[i] = StepScoreItem{StepID: r.ID, Step: r.Step, MaxScore: r.Points}
	}
	return out
}

func ladderOption(maxScore float64, basis ReadingOption, e ReviewEvidence, mode string) (ReadingOption, bool) {
	if mode == "half" {
		if len(e.Parts) > 0 || len(e.Rubric) > 0 || len(basis.PartScores) > 0 || len(basis.StepScores) > 0 || maxScore < 1 {
			return ReadingOption{}, false
		}
		half := RoundScore2(maxScore / 2)
		if half <= 0 || half >= maxScore || math.Abs(half*2-math.Round(half*2)) > 1e-6 {
			half = math.Floor(maxScore / 2)
		}
		if half <= 0 || half >= maxScore {
			return ReadingOption{}, false
		}
		return ReadingOption{
			Reading:     basis.Reading,
			Outcome:     "partial",
			EarnedScore: &half,
			Rationale:   "关键思路或主要结论部分成立，按折中给部分分。",
		}, true
	}
	a := ReadingOption{Reading: basis.Reading, Outcome: mode}
	a.StepScores = stepBasis(basis.StepScores, e.Rubric)
	var total float64
	var first string
	award := func(label string, points float64) float64 {
		if mode == "wrong" || mode == "partial" && first != "" {
			return 0
		}
		if points > 0 && first == "" {
			first = label
		}
		return points
	}
	scoreSteps := func(steps []StepScoreItem, prefix string) float64 {
		var sum float64
		for i, s := range steps {
			steps[i].Score = award(prefix+s.Step, s.MaxScore)
			steps[i].Note = ""
			sum += steps[i].Score
		}
		return RoundScore2(sum)
	}
	for _, sp := range e.Parts {
		p := GradedPartResult{PartID: sp.ID, PartNo: sp.PartNo, MaxScore: sp.MaxScore}
		for _, prior := range basis.PartScores {
			if NormalizeQuestionNo(prior.PartNo) == NormalizeQuestionNo(sp.PartNo) {
				p.StudentAnswerLatex, p.StudentSteps, p.StepScores = prior.StudentAnswerLatex, prior.StudentSteps, prior.StepScores
				break
			}
		}
		p.StepScores = stepBasis(p.StepScores, sp.Rubric)
		score := scoreSteps(p.StepScores, sp.PartNo+" · ")
		if len(p.StepScores) == 0 {
			score = award(sp.PartNo, sp.MaxScore)
		}
		p.Score = &score
		switch {
		case p.MaxScore == 0:
			p.Verdict = mode
		case SameScore(score, sp.MaxScore):
			p.Verdict = "correct"
		case score == 0:
			p.Verdict = "wrong"
		default:
			p.Verdict = "partial"
		}
		total += score
		a.PartScores = append(a.PartScores, p)
	}
	if len(a.StepScores) > 0 {
		if len(a.PartScores) > 0 && mode == "partial" {
			return a, false
		}
		stepTotal := scoreSteps(a.StepScores, "")
		if len(a.PartScores) == 0 {
			total = stepTotal
		}
	} else if len(a.PartScores) == 0 && mode == "correct" {
		total = maxScore
	}
	total = RoundScore2(total)
	a.EarnedScore = &total
	switch mode {
	case "partial":
		if first == "" || total <= 0 || total >= maxScore {
			return a, false
		}
		a.Rationale = fmt.Sprintf("若仅「%s」成立，其余采分点均未达到要求。", strings.TrimSpace(first))
	case "correct":
		a.Rationale = "若原卷作答满足全部采分要求，且结论正确。"
	case "wrong":
		a.Rationale = "若原卷作答未满足任何采分要求。"
	}
	return a, true
}
