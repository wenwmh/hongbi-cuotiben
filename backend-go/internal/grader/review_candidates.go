package grader

import (
	"fmt"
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
	add := func(key, label string, a ReadingOption) {
		if len(result) >= 4 || a.Validate(maxScore, e.Rubric, e.Parts) != nil {
			return
		}
		for _, old := range result {
			if old.SameGrade(a) {
				return
			}
		}
		a.Rationale = TruncateRunes(a.Rationale, 500)
		result = append(result, ReviewCandidate{key, label, a})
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
		add(fmt.Sprintf("alternate_%d", i+2), fmt.Sprintf("其他判法 %d", i+1), a)
	}
	if len(result) >= 2 || len(result) == 1 && primary.SameGrade(blind) && !e.HasIssues && e.Reason == "" && e.QuestionToTeacher == "" {
		return result
	}
	// Never invent a reading. The ladder offers conditional teacher decisions,
	// including when neither pass could assign a score.
	basis := primary
	if blind.EarnedScore != nil || primary.Reading == "" {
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
	used := map[string]bool{}
	for _, c := range result {
		used[c.Key] = true
	}
	for _, level := range []struct{ mode, label string }{
		{"partial", "关键步骤部分给分"}, {"correct", "符合全部要求"}, {"wrong", "未达到采分要求"},
	} {
		a, ok := ladderOption(maxScore, basis, e, level.mode)
		if !ok {
			continue
		}
		for _, key := range []string{"alternate_2", "alternate_3"} {
			if used[key] {
				continue
			}
			before := len(result)
			add(key, level.label, a)
			used[key] = len(result) > before
			break
		}
	}
	return result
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
			score = award(sp.PartNo, p.MaxScore)
		}
		p.Score = &score
		switch {
		case p.MaxScore == 0:
			p.Verdict = mode
		case SameScore(score, p.MaxScore):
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
