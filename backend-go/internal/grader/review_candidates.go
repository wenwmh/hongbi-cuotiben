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

func primaryCandidateLabel(maxScore float64, primary, blind ReadingOption) (string, string) {
	hasBlind := blind.EarnedScore != nil || strings.TrimSpace(blind.Outcome) != ""
	cleanRat := CleanReviewRequestTail(primary.Rationale)
	if hasBlind {
		if maxScore == 0 && primary.Outcome != "" && primary.Outcome != "review" && primary.Outcome != blind.Outcome {
			return "按初审判" + verdictLabelCN(primary.Outcome), cleanRat
		}
		if maxScore > 0 && primary.EarnedScore != nil && blind.EarnedScore != nil && !sameOptScore(primary.EarnedScore, blind.EarnedScore) {
			return fmt.Sprintf("按初审给 %g 分", *primary.EarnedScore), cleanRat
		}
		return "采纳初审", cleanRat
	}
	if part := singleUncertainCompositePart(primary.PartScores); part != nil {
		if maxScore == 0 && part.Verdict == "partial" {
			return fmt.Sprintf("小问 %s 保持半对", part.PartNo), cleanRat
		}
		if part.MaxScore > 0 && part.Score != nil && *part.Score > 0 && !SameScore(*part.Score, part.MaxScore) {
			return fmt.Sprintf("小问 %s 按初审给 %g 分", part.PartNo, *part.Score), cleanRat
		}
	}
	if maxScore == 0 {
		switch primary.Outcome {
		case "correct":
			return "认可作答，判正确", cleanRat
		case "partial":
			return "按初审暂判半对", cleanRat
		case "wrong":
			return "按初审暂判错误", cleanRat
		default:
			return "采纳初审", cleanRat
		}
	}
	if primary.EarnedScore != nil {
		switch {
		case SameScore(*primary.EarnedScore, maxScore):
			if focusDoubtSentence.MatchString(primary.Rationale) {
				return "宽口径认可，按满分计", "认可现有推导过程与正确结论，按满分给分。"
			}
			return "认可作答，按满分计", cleanRat
		case *primary.EarnedScore == 0:
			return "按初审判定不给分", cleanRat
		default:
			return "按初审给部分分", cleanRat
		}
	}
	return "采纳初审", cleanRat
}

func fallbackAlternativeLabel(maxScore float64, a ReadingOption, index int) string {
	if lbl := strings.TrimSpace(a.Label); lbl != "" {
		return lbl
	}
	if maxScore == 0 {
		switch a.Outcome {
		case "correct":
			return "判正确"
		case "partial":
			return "判半对"
		case "wrong":
			return "判错误"
		}
	} else if a.EarnedScore != nil {
		switch {
		case SameScore(*a.EarnedScore, maxScore):
			return "宽口径按满分计"
		case *a.EarnedScore == 0:
			return "核心依据不足，不给分"
		default:
			return fmt.Sprintf("部分过程/结论给分（%g 分）", *a.EarnedScore)
		}
	}
	return fmt.Sprintf("备选判法 %d", index+1)
}

func blindCandidateLabel(maxScore float64, primary, blind ReadingOption) string {
	if maxScore == 0 && blind.Outcome != "" && blind.Outcome != "review" && blind.Outcome != primary.Outcome {
		return "按复核判" + verdictLabelCN(blind.Outcome)
	}
	if maxScore > 0 && primary.EarnedScore != nil && blind.EarnedScore != nil && !sameOptScore(primary.EarnedScore, blind.EarnedScore) {
		return fmt.Sprintf("按独立复核给 %g 分", *blind.EarnedScore)
	}
	return "采纳独立复核"
}

func isProseOnlyTwin(primary, blind ReadingOption) bool {
	if primary.Outcome == "" || blind.Outcome == "" || primary.Outcome != blind.Outcome {
		return false
	}
	if !sameOptScore(primary.EarnedScore, blind.EarnedScore) ||
		haveStepScoreDisagreement(primary.StepScores, blind.StepScores) ||
		HavePartResultsDisagreement(primary.PartScores, blind.PartScores) {
		return false
	}
	// Preserve genuine short atomic reading splits (e.g. "x=1" vs "x=-1"), collapse multi-sentence proof transcripts.
	if IsShortAtomicReading(primary.Reading) && IsShortAtomicReading(blind.Reading) && differentReadings(primary.Reading, blind.Reading) {
		return false
	}
	return true
}

// BuildReviewCandidates projects deterministic options on both read and locked decision paths.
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
		a.Label = ""
		a.Rationale = TruncateRunes(CleanReviewRequestTail(a.Rationale), 500)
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
		if len(parts) == 0 && primary.EarnedScore == nil && len(blind.PartScores) >= 2 {
			parts = blind.PartScores
		}
		for _, part := range parts {
			e.Parts = append(e.Parts, StandardPartItem{ID: part.PartID, PartNo: part.PartNo, MaxScore: part.MaxScore})
		}
	}
	if len(e.Parts) == 0 && len(primary.PartScores) == 0 && len(blind.PartScores) > 0 {
		blind.PartScores = nil
	}

	binaryObj := isBinaryObjectiveEvidence(e, primary, blind)
	if binaryObj {
		e.BinaryObjective = true
	}

	primLabel, primRat := primaryCandidateLabel(maxScore, primary, blind)
	primaryForCard := primary
	primaryForCard.Rationale = primRat
	add("primary", primLabel, primaryForCard)
	if !isProseOnlyTwin(primary, blind) {
		add("alternate", blindCandidateLabel(maxScore, primary, blind), blind)
	}
	for i, a := range e.Alternatives {
		if i >= 3 {
			break
		}
		if binaryObj && isPartialCreditOption(maxScore, a) {
			continue
		}
		if !IsAdoptableAnswerReading(a.Reading) && IsAdoptableAnswerReading(primary.Reading) {
			a.Reading = primary.Reading
		}
		addNext(fallbackAlternativeLabel(maxScore, a, i), a)
	}
	singleConfirmed := len(result) == 1 && primary.SameGrade(blind) && !e.HasIssues && e.Reason == "" && e.QuestionToTeacher == ""
	if singleConfirmed {
		return result
	}
	// Keep two-sided same-score reading/step-swap pairs minimal on scored items unless they split
	// across distinct totals or verdicts (and never truncate 0-point mastery ladders).
	if maxScore > 0 && len(result) >= 2 && primary.Outcome == blind.Outcome &&
		primary.EarnedScore != nil && blind.EarnedScore != nil && sameOptScore(primary.EarnedScore, blind.EarnedScore) {
		return result
	}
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

	// 1. Composite multi-part questions: only vary uncertain parts; keep settled parts intact.
	if compositeOpts := targetedCompositeOptions(maxScore, basis, primary, blind, e); len(compositeOpts) > 0 {
		for _, opt := range compositeOpts {
			if len(result) >= 4 {
				break
			}
			addNext(opt.label, opt.option)
		}
		return result
	}

	// 2. Multi-step rubric questions: offer targeted step-deduction & cumulative options.
	for _, opt := range progressiveStepOptions(maxScore, basis, e) {
		if len(result) >= 4 {
			return result
		}
		addNext(opt.label, opt.option)
	}

	// 3. Standard ladder fallback (partial -> full -> zero -> half-credit).
	// Binary atomic objective questions (single-choice / boolean / single-blank) forbid partial & half cards.
	ladderLevels := []struct{ mode, label string }{
		{"partial", "关键步骤部分给分"}, {"correct", "认可作答，按满分计"}, {"wrong", "推导依据不足，不给分"}, {"half", "给部分过程或结论分"},
	}
	if maxScore == 0 {
		ladderLevels = []struct{ mode, label string }{
			{"correct", "认可作答，判正确"}, {"partial", "判半对（部分掌握）"}, {"wrong", "推导依据不足，判错误"},
		}
	}
	for _, level := range ladderLevels {
		if len(result) >= 4 {
			break
		}
		if binaryObj && (level.mode == "partial" || level.mode == "half") {
			continue
		}
		a, ok := ladderOption(maxScore, basis, e, level.mode)
		if !ok {
			continue
		}
		alreadyCovered := false
		for _, existing := range result {
			if existing.Outcome == a.Outcome {
				alreadyCovered = true
				break
			}
		}
		if alreadyCovered {
			continue
		}
		addNext(level.label, a)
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
	if e.BinaryObjective && (mode == "half" || mode == "partial") {
		return ReadingOption{}, false
	}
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
	if maxScore == 0 && len(a.PartScores) == 0 {
		switch mode {
		case "partial":
			a.Rationale = "核心思路或最终结论成立，中间推导存在跳步或瑕疵，按半对计。"
			return a, true
		case "correct":
			a.Rationale = "核心推导依据与最终结论均成立，判为正确。"
			return a, true
		case "wrong":
			a.Rationale = "关键推导依据不成立，判为错误。"
			return a, true
		default:
			return a, false
		}
	}
	switch mode {
	case "partial":
		if first == "" || total <= 0 || total >= maxScore {
			return a, false
		}
		a.Rationale = fmt.Sprintf("「%s」达标给分，其余步骤未达采分要求。", strings.TrimSpace(first))
	case "correct":
		a.Rationale = "推导与结论均满足采分要求，按满分给分。"
	case "wrong":
		a.Rationale = "核心推导依据未满足采分要求，不给分。"
	}
	return a, true
}
