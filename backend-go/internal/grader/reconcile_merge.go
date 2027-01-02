package grader

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

func haveStepScoreDisagreement(a, b []StepScoreItem) bool {
	if len(a) != len(b) {
		return true
	}
	if len(a) == 0 {
		return false
	}
	rem := append([]StepScoreItem(nil), b...)
	for _, left := range a {
		idx := -1
		for i, right := range rem {
			if left.StepID != "" && right.StepID != "" {
				if left.StepID == right.StepID {
					idx = i
					break
				}
			} else if NormalizeRubricStep(left.Step) == NormalizeRubricStep(right.Step) {
				idx = i
				break
			}
		}
		if idx < 0 {
			return true
		}
		right := rem[idx]
		rem = append(rem[:idx], rem[idx+1:]...)
		if NormalizeRubricStep(left.Step) != NormalizeRubricStep(right.Step) ||
			math.Abs(left.Score-right.Score) > 0.001 ||
			math.Abs(left.MaxScore-right.MaxScore) > 0.001 {
			return true
		}
	}
	return false
}

func MergeAnswerRegions(a, b []AnswerRegion) []AnswerRegion {
	combined := make([]AnswerRegion, 0, len(a)+len(b))
	combined = append(combined, a...)
	combined = append(combined, b...)
	if len(combined) == 0 {
		return nil
	}
	explicitPages := make(map[int]bool)
	for _, rg := range combined {
		if rg.Source != "anchor_fallback" {
			explicitPages[rg.Page] = true
		}
	}
	seen := make(map[string]bool)
	var out []AnswerRegion
	for _, rg := range combined {
		if rg.Source == "anchor_fallback" && explicitPages[rg.Page] {
			continue
		}
		k := fmt.Sprintf("%d:%g,%g,%g,%g:%s", rg.Page, rg.BBox[0], rg.BBox[1], rg.BBox[2], rg.BBox[3], rg.Kind)
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, rg)
	}
	return out
}

// HavePartResultsDisagreement compares corresponding parts independently of their order.
func HavePartResultsDisagreement(a, b []GradedPartResult) bool {
	if len(a) == 0 && len(b) == 0 {
		return false
	}
	if len(a) != len(b) {
		return true
	}
	mapB := make(map[string]GradedPartResult, len(b))
	for _, p := range b {
		mapB[NormalizeQuestionNo(p.PartNo)] = p
	}
	for _, pa := range a {
		pb, ok := mapB[NormalizeQuestionNo(pa.PartNo)]
		if !ok || !sameOptScore(pa.Score, pb.Score) || pa.Verdict != pb.Verdict ||
			differentReadings(pa.StudentAnswerLatex, pb.StudentAnswerLatex) ||
			!SameScore(pa.MaxScore, pb.MaxScore) || haveStepScoreDisagreement(pa.StepScores, pb.StepScores) {
			return true
		}
	}
	return false
}

func sameOptScore(a, b *float64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return SameScore(*a, *b)
}

func sameOptFloat(a, b *float64) bool {
	return sameOptScore(a, b)
}

func uniqueJoinLines(lines []string) string {
	seen := make(map[string]bool)
	var out []string
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t == "" || seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, l)
	}
	return strings.Join(out, "\n")
}

func partEvidenceScore(pr GradedPartResult) int {
	sc := len(pr.StudentSteps)*10 + len(pr.StepScores)*10
	if strings.TrimSpace(pr.StudentAnswerLatex) != "" {
		sc += 5
	}
	if strings.TrimSpace(pr.Comment) != "" {
		sc += 2
	}
	if pr.Score != nil {
		sc += 3
	}
	return sc
}

func MergePartResults(existing, incoming []GradedPartResult, preferIncomingOnTie bool) []GradedPartResult {
	if len(existing) == 0 && len(incoming) == 0 {
		return nil
	}
	byKey := make(map[string]GradedPartResult)
	for _, pr := range existing {
		byKey[NormalizeQuestionNo(pr.PartNo)] = pr
	}
	for _, pr := range incoming {
		k := NormalizeQuestionNo(pr.PartNo)
		prev, ok := byKey[k]
		if !ok {
			byKey[k] = pr
			continue
		}
		evPrev, evIn := partEvidenceScore(prev), partEvidenceScore(pr)
		chosen, other := prev, pr
		if evIn > evPrev || (evIn == evPrev && preferIncomingOnTie) {
			chosen, other = pr, prev
		}
		if chosen.PartID == "" {
			chosen.PartID = other.PartID
		}
		if chosen.StudentAnswerLatex == "" {
			chosen.StudentAnswerLatex = other.StudentAnswerLatex
		}
		if len(other.StudentSteps) > len(chosen.StudentSteps) {
			chosen.StudentSteps = other.StudentSteps
		}
		if len(other.StepScores) > len(chosen.StepScores) {
			chosen.StepScores = other.StepScores
		}
		byKey[k] = chosen
	}
	out := make([]GradedPartResult, 0, len(byKey))
	for _, pr := range byKey {
		out = append(out, pr)
	}
	sort.Slice(out, func(i, j int) bool { return CompareQuestionNos(out[i].PartNo, out[j].PartNo) < 0 })
	return out
}

func MergeAIMetaCalls(target, incoming *AIMeta) *AIMeta {
	if incoming == nil {
		return target
	}
	if target == nil {
		cp := *incoming
		return &cp
	}
	seen := make(map[string]bool)
	keyOf := func(m *AIMeta) string {
		if m.CallID != "" {
			return m.CallID
		}
		return fmt.Sprintf("legacy:%d:%d:%d", m.DurationMs, m.InputTokens, m.OutputTokens)
	}
	seen[keyOf(target)] = true
	for _, ex := range target.ExtraCalls {
		seen[ex.CallID] = true
	}
	inCID := incoming.CallID
	if inCID == "" {
		inCID = fmt.Sprintf("merged-%d-%d-%d", incoming.DurationMs, incoming.InputTokens, incoming.OutputTokens)
	}
	inCalls := make([]AICallUsage, 0, 1+len(incoming.ExtraCalls))
	inCalls = append(inCalls, AICallUsage{
		CallID: inCID, DurationMs: incoming.DurationMs, InputTokens: incoming.InputTokens,
		CachedInputTokens: incoming.CachedInputTokens, OutputTokens: incoming.OutputTokens, CostUsd: incoming.CostUsd,
	})
	inCalls = append(inCalls, incoming.ExtraCalls...)
	extras := append([]AICallUsage(nil), target.ExtraCalls...)
	for _, c := range inCalls {
		if !seen[c.CallID] {
			seen[c.CallID] = true
			extras = append(extras, c)
		}
	}
	if len(extras) == len(target.ExtraCalls) {
		return target
	}
	cp := *target
	cp.ExtraCalls = extras
	return &cp
}

func MergeDuplicateQuestion(existing, incoming GradedQuestion) GradedQuestion {
	exPages := existing.Pages
	if len(exPages) == 0 {
		exPages = []int{existing.Page}
	}
	inPages := incoming.Pages
	if len(inPages) == 0 {
		inPages = []int{incoming.Page}
	}
	exSet := make(map[int]bool, len(exPages))
	for _, p := range exPages {
		exSet[p] = true
	}
	addedCount := 0
	for _, p := range inPages {
		if !exSet[p] {
			addedCount++
		}
	}
	mergedPages := sortIntsUniq(append(append([]int(nil), exPages...), inPages...))
	hasDisagree := !sameOptFloat(existing.Score, incoming.Score) ||
		existing.Verdict != incoming.Verdict ||
		differentReadings(existing.StudentAnswerLatex, incoming.StudentAnswerLatex) ||
		haveStepScoreDisagreement(existing.StepScores, incoming.StepScores) ||
		HavePartResultsDisagreement(existing.PartResults, incoming.PartResults)
	mergedMeta := MergeAIMetaCalls(existing.AIMeta, incoming.AIMeta)
	eitherRev := existing.Status == "needs_review" || incoming.Status == "needs_review" ||
		existing.PrimaryStatus == "needs_review" || incoming.PrimaryStatus == "needs_review" ||
		existing.HardGateReason != "" || incoming.HardGateReason != "" ||
		existing.SameWindowDuplicateCount > 0 || incoming.SameWindowDuplicateCount > 0
	mergedRegions := MergeAnswerRegions(existing.AnswerRegions, incoming.AnswerRegions)
	completeness := func(r GradedQuestion) int {
		return len(r.StudentSteps) + len(r.StepScores) + len(r.PartResults)*2
	}
	exSteps, inSteps := completeness(existing), completeness(incoming)
	stickyOverflow := existing.PageOverflowed || incoming.PageOverflowed
	mergedSet := make(map[int]bool, len(mergedPages))
	for _, p := range mergedPages {
		mergedSet[p] = true
	}
	var remDropped []int
	for _, p := range sortIntsUniq(append(append([]int(nil), existing.DroppedPages...), incoming.DroppedPages...)) {
		if !mergedSet[p] {
			remDropped = append(remDropped, p)
		}
	}
	mergedIncomplete := stickyOverflow || len(remDropped) > 0 ||
		(existing.HasIncompletePages && len(existing.DroppedPages) == 0) ||
		(incoming.HasIncompletePages && len(incoming.DroppedPages) == 0)

	pickFig := func(a, b, c GradedQuestion) (*[4]float64, *int) {
		for _, r := range []GradedQuestion{a, b, c} {
			if r.FigureBBox != nil {
				return r.FigureBBox, r.FigurePage
			}
		}
		return nil, nil
	}
	pickOpt := func(a, b, c *string) *string {
		for _, p := range []*string{a, b, c} {
			if p != nil {
				return p
			}
		}
		return nil
	}

	if addedCount == 0 && !hasDisagree && !eitherRev {
		pickIn := len(inPages) > len(exPages) || (len(inPages) == len(exPages) && inSteps > exSteps)
		pref := existing
		if pickIn {
			pref = incoming
		}
		pref.Pages, pref.AnswerRegions = mergedPages, mergedRegions
		pref.SelectedOption = pickOpt(pref.SelectedOption, existing.SelectedOption, incoming.SelectedOption)
		pref.PartResults = MergePartResults(existing.PartResults, incoming.PartResults, pickIn)
		pref.AIMeta = mergedMeta
		pref.FigureBBox, pref.FigurePage = pickFig(pref, existing, incoming)
		pref.HasIncompletePages, pref.PageOverflowed, pref.DroppedPages = mergedIncomplete, stickyOverflow, remDropped
		return pref
	}

	pickIn := len(inPages) > len(exPages) ||
		(len(inPages) == len(exPages) && (inSteps > exSteps || (inSteps == exSteps && (incoming.Status == "needs_review" || existing.Status != "needs_review"))))
	chosen := existing
	if pickIn {
		chosen = incoming
	}
	mergedParts := MergePartResults(existing.PartResults, incoming.PartResults, pickIn)
	chosenPages := chosen.Pages
	if len(chosenPages) == 0 {
		chosenPages = []int{chosen.Page}
	}
	pageOverflow := len(mergedPages) > 40
	finalPages := mergedPages
	if pageOverflow {
		finalPages = chosenPages
	}
	finalSet := make(map[int]bool, len(finalPages))
	for _, p := range finalPages {
		finalSet[p] = true
	}
	finalDropped := append([]int(nil), remDropped...)
	if pageOverflow {
		for _, p := range mergedPages {
			if !finalSet[p] {
				finalDropped = append(finalDropped, p)
			}
		}
	}
	finalDropped = sortIntsUniq(finalDropped)
	finalOverflow := stickyOverflow || pageOverflow

	var notes []string
	if strings.TrimSpace(chosen.Comment) != "" {
		notes = append(notes, chosen.Comment)
	}
	if hasDisagree || addedCount > 0 {
		notes = append(notes, CrossWindowReviewNote)
	}
	if pageOverflow {
		notes = append(notes, fmt.Sprintf("跨窗页码并集超过 40 页上限，已仅保留当前判分依据页并转人工复核；完整页码证据：%v", mergedPages))
	}
	if !hasDisagree && addedCount == 0 && eitherRev {
		notes = append(notes, "不同批改窗口至少一方要求人工复核，请核对本题的判分与步骤依据")
	}
	chosen.Comment = uniqueJoinLines(notes)
	if len(mergedParts) > len(chosen.PartResults) {
		allScored, sum := true, 0.0
		for _, p := range mergedParts {
			if p.Score == nil || p.Verdict == "review" {
				allScored = false
				break
			}
			sum += *p.Score
		}
		sum = RoundScore2(sum)
		if allScored && sum <= chosen.MaxScore+0.01 {
			sc := math.Min(chosen.MaxScore, sum)
			chosen.Score = &sc
			chosen.Verdict = AggregatePartVerdict(mergedParts, sc, chosen.MaxScore)
		} else if !allScored {
			chosen.Score = nil
			chosen.Verdict = "review"
		}
	}
	chosen.Pages, chosen.AnswerRegions, chosen.Status = finalPages, mergedRegions, "needs_review"
	chosen.SameWindowDuplicateCount = existing.SameWindowDuplicateCount + incoming.SameWindowDuplicateCount
	if existing.PrimaryStatus == "needs_review" || incoming.PrimaryStatus == "needs_review" {
		chosen.PrimaryStatus = "needs_review"
	} else if chosen.PrimaryStatus == "" && (existing.PrimaryStatus != "" || incoming.PrimaryStatus != "") {
		chosen.PrimaryStatus = "ok"
	}
	fallbackGate := "cross_window_needs_review"
	if chosen.SameWindowDuplicateCount > 0 && !hasDisagree && addedCount == 0 {
		fallbackGate = "same_window_duplicate"
	}
	chosen.HardGateReason = firstNonEmpty(chosen.HardGateReason, existing.HardGateReason, incoming.HardGateReason, fallbackGate)
	chosen.QuestionToTeacher = firstNonEmpty(chosen.QuestionToTeacher, existing.QuestionToTeacher, incoming.QuestionToTeacher)
	if len(chosen.Alternatives) == 0 {
		if len(existing.Alternatives) > 0 {
			chosen.Alternatives = existing.Alternatives
		} else if len(incoming.Alternatives) > 0 {
			chosen.Alternatives = incoming.Alternatives
		}
	}
	chosen.SelectedOption = pickOpt(chosen.SelectedOption, existing.SelectedOption, incoming.SelectedOption)
	chosen.PartResults, chosen.AIMeta = mergedParts, mergedMeta
	chosen.FigureBBox, chosen.FigurePage = pickFig(chosen, existing, incoming)
	chosen.HasIncompletePages = finalOverflow || len(finalDropped) > 0 || mergedIncomplete
	chosen.PageOverflowed, chosen.DroppedPages = finalOverflow, finalDropped
	return chosen
}
