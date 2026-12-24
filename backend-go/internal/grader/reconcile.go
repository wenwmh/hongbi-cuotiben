package grader

import (
	"context"
	"fmt"
	"sort"
	"strings"
)

func FoldFlatRowsIntoCompositeParent(std StandardItem, childRows []GradedQuestion) GradedQuestion {
	sorted := append([]GradedQuestion(nil), childRows...)
	sort.Slice(sorted, func(i, j int) bool { return CompareQuestionNos(sorted[i].QuestionNo, sorted[j].QuestionNo) < 0 })
	byNorm := make(map[string]StandardPartItem, len(std.Parts))
	for _, p := range std.Parts {
		byNorm[NormalizeQuestionNo(p.PartNo)] = p
	}
	partResults := make([]GradedPartResult, len(sorted))
	for i, row := range sorted {
		parsed := ParseHierarchicalQuestionNo(row.QuestionNo)
		subNo := firstNonEmpty(parsed.SubLabel, fmt.Sprintf("(%d)", i+1))
		sp, ok := byNorm[NormalizeQuestionNo(subNo)]
		partNo, partID := subNo, ""
		if ok {
			partNo, partID = sp.PartNo, sp.ID
		}
		partResults[i] = GradedPartResult{
			PartID: partID, PartNo: partNo, Verdict: row.Verdict, Score: row.Score, MaxScore: row.MaxScore,
			StudentAnswerLatex: row.StudentAnswerLatex, StudentSteps: row.StudentSteps, StepScores: row.StepScores,
			ErrorTag: row.ErrorTag, Comment: row.Comment,
		}
	}
	var allPages []int
	var mergedRegions []AnswerRegion
	var mergedMeta *AIMeta
	for _, r := range sorted {
		if len(r.Pages) > 0 {
			allPages = append(allPages, r.Pages...)
		} else {
			allPages = append(allPages, r.Page)
		}
		mergedRegions = MergeAnswerRegions(mergedRegions, r.AnswerRegions)
		mergedMeta = MergeAIMetaCalls(mergedMeta, r.AIMeta)
	}
	mergedPages := sortIntsUniq(allPages)
	covered := make(map[string]bool)
	for _, pr := range partResults {
		covered[NormalizeQuestionNo(pr.PartNo)] = true
	}
	var missing []string
	for _, sp := range std.Parts {
		if !covered[NormalizeQuestionNo(sp.PartNo)] {
			missing = append(missing, sp.PartNo)
		}
	}
	allScored, rawSum, anyRev := true, 0.0, false
	for _, pr := range partResults {
		if pr.Score == nil {
			allScored = false
		} else {
			rawSum += *pr.Score
		}
	}
	for _, r := range sorted {
		if r.Status == "needs_review" || r.Verdict == "review" {
			anyRev = true
		}
	}
	rawSum = RoundScore2(rawSum)
	var finalScore *float64
	finalVerdict := "review"
	if len(missing) == 0 && allScored {
		finalScore = floatPtr(rawSum)
		finalVerdict = aggregatePartVerdict(partResults, rawSum, std.MaxScore)
	}
	primaryPage := sorted[0].Page
	if len(mergedPages) > 0 {
		primaryPage = mergedPages[0]
	}
	var anchorY *float64
	for _, r := range sorted {
		if r.Page == primaryPage && r.AnchorY != nil {
			anchorY = r.AnchorY
			break
		}
	}
	var comments, answers, steps []string
	var firstErrTag *string
	hasInc := false
	var dropped []int
	for i, r := range sorted {
		if c := strings.TrimSpace(r.Comment); c != "" {
			comments = append(comments, partResults[i].PartNo+" "+c)
		}
		if a := strings.TrimSpace(r.StudentAnswerLatex); a != "" {
			answers = append(answers, partResults[i].PartNo+" "+a)
		}
		steps = append(steps, r.StudentSteps...)
		if finalVerdict != "correct" && firstErrTag == nil && r.ErrorTag != nil {
			firstErrTag = r.ErrorTag
		}
		if r.HasIncompletePages {
			hasInc = true
			dropped = append(dropped, r.DroppedPages...)
		}
	}
	if len(missing) > 0 {
		comments = append(comments, "模型按扁平小问返回并已自动折叠归并，但遗漏小问 "+strings.Join(missing, "、")+"，请人工核对")
	}
	status := "ok"
	if len(missing) > 0 || anyRev || finalScore == nil {
		status = "needs_review"
	}
	return GradedQuestion{
		AIMeta: mergedMeta, QuestionNo: std.No, Page: primaryPage, Pages: mergedPages, AnchorY: anchorY,
		AnswerRegions: mergedRegions, PartResults: partResults, Verdict: finalVerdict, Score: finalScore,
		MaxScore: std.MaxScore, Status: status, StudentAnswerLatex: strings.Join(answers, "\n"),
		StudentSteps: steps, StepScores: []StepScoreItem{}, ErrorTag: firstErrTag, Comment: strings.Join(comments, "\n"),
		HasIncompletePages: hasInc, DroppedPages: sortIntsUniq(dropped),
	}
}

func AlignCompositeAndFlatGrades(merged map[string]GradedQuestion, standards []StandardItem) map[string]GradedQuestion {
	if len(standards) == 0 || len(merged) == 0 {
		return merged
	}
	working := make(map[string]GradedQuestion, len(merged))
	for k, v := range merged {
		working[k] = v
	}
	for _, std := range standards {
		if len(std.Parts) == 0 {
			continue
		}
		hasDirect := false
		for _, row := range working {
			if MatchStandard(row.QuestionNo, []StandardItem{std}) != nil {
				hasDirect = true
				break
			}
		}
		if hasDirect {
			continue
		}
		var childKeys []string
		var childRows []GradedQuestion
		for k, row := range working {
			if MatchStandard(row.QuestionNo, standards) != nil {
				continue
			}
			parsed := ParseHierarchicalQuestionNo(row.QuestionNo)
			if parsed.SubLabel != "" && MatchStandard(parsed.ParentNo, []StandardItem{std}) != nil {
				childKeys = append(childKeys, k)
				childRows = append(childRows, row)
			}
		}
		if len(childRows) > 0 {
			for _, k := range childKeys {
				delete(working, k)
			}
			folded := FoldFlatRowsIntoCompositeParent(std, childRows)
			pk := NormalizeQuestionNo(std.No)
			if ex, ok := working[pk]; ok {
				working[pk] = MergeDuplicateQuestion(ex, folded)
			} else {
				working[pk] = folded
			}
		}
	}
	keys := make([]string, 0, len(working))
	for k := range working {
		keys = append(keys, k)
	}
	for _, k := range keys {
		row, ok := working[k]
		if !ok || len(row.PartResults) == 0 || MatchStandard(row.QuestionNo, standards) != nil {
			continue
		}
		type pair struct {
			std StandardItem
			pr  GradedPartResult
		}
		var pairs []pair
		for _, pr := range row.PartResults {
			if matched := MatchStandard(row.QuestionNo+pr.PartNo, standards); matched != nil {
				pairs = append(pairs, pair{std: *matched, pr: pr})
			}
		}
		if len(pairs) == 0 {
			continue
		}
		delete(working, k)
		for idx, p := range pairs {
			var m *AIMeta
			if idx == 0 {
				m = row.AIMeta
			}
			maxSc := p.pr.MaxScore
			if maxSc <= 0 {
				maxSc = p.std.MaxScore
			}
			st := "ok"
			if row.Status == "needs_review" || p.pr.Verdict == "review" || p.pr.Score == nil {
				st = "needs_review"
			}
			childRow := GradedQuestion{
				AIMeta: m, QuestionNo: p.std.No, Page: row.Page, Pages: row.Pages, AnchorY: row.AnchorY,
				AnswerRegions: row.AnswerRegions, Verdict: p.pr.Verdict, Score: p.pr.Score, MaxScore: maxSc,
				Status: st, StudentAnswerLatex: p.pr.StudentAnswerLatex, StudentSteps: p.pr.StudentSteps,
				StepScores: p.pr.StepScores, ErrorTag: p.pr.ErrorTag, Comment: firstNonEmpty(p.pr.Comment, row.Comment),
			}
			ck := NormalizeQuestionNo(p.std.No)
			if ex, exists := working[ck]; exists {
				working[ck] = MergeDuplicateQuestion(ex, childRow)
			} else {
				working[ck] = childRow
			}
		}
	}
	return working
}

// ReconcileGrades aligns composite/flat rows, enforces standards, adds missed questions, and applies 2D guardrails.
func ReconcileGrades(merged map[string]GradedQuestion, standards []StandardItem) []GradedQuestion {
	aligned := AlignCompositeAndFlatGrades(merged, standards)
	normMerged := make(map[string]GradedQuestion, len(aligned))
	for _, row := range aligned {
		std := MatchStandard(row.QuestionNo, standards)
		canonNo := row.QuestionNo
		if std != nil {
			canonNo = std.No
			row.QuestionNo = std.No
		}
		key := NormalizeQuestionNo(canonNo)
		if ex, ok := normMerged[key]; ok {
			normMerged[key] = MergeDuplicateQuestion(ex, row)
		} else {
			normMerged[key] = row
		}
	}
	byNo := make(map[string]*StandardItem, len(standards))
	for i := range standards {
		byNo[NormalizeQuestionNo(standards[i].No)] = &standards[i]
	}
	keys := make([]string, 0, len(normMerged))
	for k := range normMerged {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		return CompareQuestionNos(normMerged[keys[i]].QuestionNo, normMerged[keys[j]].QuestionNo) < 0
	})
	rows := make([]GradedQuestion, 0, len(normMerged)+len(standards))
	for _, k := range keys {
		rows = append(rows, CheckStandard(normMerged[k], byNo[k]))
	}
	for i := range standards {
		k := NormalizeQuestionNo(standards[i].No)
		if _, ok := normMerged[k]; ok {
			continue
		}
		rows = append(rows, GradedQuestion{
			QuestionNo: standards[i].No, MaxScore: standards[i].MaxScore, Score: nil, Verdict: "review",
			Status: "needs_review", Comment: "AI 漏判本题，请人工核对", Page: 1, Pages: []int{},
			StudentSteps: []string{}, StepScores: []StepScoreItem{},
		})
	}
	return ApplyAnswerRegionGuardrails(rows)
}

func GradeSubmission(ctx context.Context, input GradingInput) ([]GradedQuestion, error) {
	merged, err := GradeWindows(ctx, input)
	if err != nil {
		return nil, err
	}
	return ReconcileGrades(merged, input.Questions), nil
}

func IsUnlocatedMissedResult(aiMeta *AIMeta, teacherOverridden bool, anchorY *float64, score *float64, verdict string, pages []int, comment string) bool {
	if len(pages) == 0 {
		return true
	}
	return aiMeta == nil && !teacherOverridden && anchorY == nil && score == nil &&
		verdict == "review" && len(pages) == 1 && pages[0] == 1 && strings.Contains(comment, "AI 漏判本题")
}

func sameOptFloat(a, b *float64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func aggregatePartVerdict(parts []GradedPartResult, sum, maxScore float64) string {
	allCorrect, allBlank, allWrong := true, true, true
	for _, p := range parts {
		if p.Verdict != "correct" {
			allCorrect = false
		}
		if p.Verdict != "blank" {
			allBlank = false
		}
		if p.Verdict != "wrong" {
			allWrong = false
		}
	}
	switch {
	case allCorrect:
		return "correct"
	case allBlank:
		return "blank"
	case allWrong:
		return "wrong"
	case sum >= maxScore-0.001:
		return "correct"
	case sum > 0:
		return "partial"
	default:
		return "wrong"
	}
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
