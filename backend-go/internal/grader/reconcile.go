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
		partNo, partID := subNo, ""
		if sp, ok := byNorm[NormalizeQuestionNo(subNo)]; ok {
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
	for i, pr := range partResults {
		if sorted[i].Status == "needs_review" || sorted[i].Verdict == "review" {
			anyRev = true
		}
		if pr.Score == nil || pr.Verdict == "review" {
			allScored, anyRev = false, true
		} else {
			rawSum += *pr.Score
		}
	}
	rawSum = RoundScore2(rawSum)
	var finalScore *float64
	finalVerdict := "review"
	if len(missing) == 0 && allScored && !anyRev {
		finalScore = floatPtr(rawSum)
		finalVerdict = AggregatePartVerdict(partResults, rawSum, std.MaxScore)
	}
	primaryPage := sorted[0].Page
	if len(mergedPages) > 0 {
		primaryPage = mergedPages[0]
	}
	var anchorY *float64
	var comments, answers, steps []string
	var firstErrTag *string
	var dropped []int
	hasInc := false
	for i, r := range sorted {
		if anchorY == nil && r.Page == primaryPage && r.AnchorY != nil {
			anchorY = r.AnchorY
		}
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

func buildDupNormSet(standards []StandardItem) map[string]bool {
	seen, dups := make(map[string]bool, len(standards)), make(map[string]bool)
	for i := range standards {
		nk := NormalizeQuestionNo(standards[i].No)
		if seen[nk] {
			dups[nk] = true
		}
		seen[nk] = true
	}
	return dups
}

func AlignCompositeAndFlatGrades(merged map[string]GradedQuestion, standards []StandardItem) map[string]GradedQuestion {
	aligned, _ := alignCompositeAndFlatGradesWithAudit(merged, standards, buildDupNormSet(standards))
	return aligned
}

func alignCompositeAndFlatGradesWithAudit(merged map[string]GradedQuestion, standards []StandardItem, dupNormSet map[string]bool) (map[string]GradedQuestion, []GradingAnomaly) {
	if len(standards) == 0 || len(merged) == 0 {
		return merged, nil
	}
	var anomalies []GradingAnomaly
	working := make(map[string]GradedQuestion, len(merged))
	for k, v := range merged {
		working[k] = v
	}
	for _, std := range standards {
		if len(std.Parts) == 0 || dupNormSet[NormalizeQuestionNo(std.No)] {
			continue
		}
		var directKey string
		for k, row := range working {
			if (std.PaperItemID != "" && row.PaperItemID == std.PaperItemID) ||
				(row.PaperItemID == "" && MatchStandard(row.QuestionNo, []StandardItem{std}) != nil) {
				directKey = k
				break
			}
		}
		var childKeys []string
		var childRows []GradedQuestion
		for k, row := range working {
			if row.PaperItemID != "" || MatchStandard(row.QuestionNo, standards) != nil {
				continue
			}
			parsed := ParseHierarchicalQuestionNo(row.QuestionNo)
			if parsed.SubLabel != "" && MatchStandard(parsed.ParentNo, []StandardItem{std}) != nil {
				childKeys = append(childKeys, k)
				childRows = append(childRows, row)
			}
		}
		if directKey != "" {
			if len(childRows) > 0 {
				sort.Strings(childKeys)
				droppedNos := make([]string, 0, len(childKeys))
				for _, ck := range childKeys {
					cr := working[ck]
					droppedNos = append(droppedNos, cr.QuestionNo)
					anomalies = append(anomalies, GradingAnomaly{
						Kind: "composite_flat_mixed", QuestionNo: cr.QuestionNo,
						Score: cr.Score, MaxScore: cr.MaxScore, Verdict: cr.Verdict,
						Detail: fmt.Sprintf("模型同时返回母题 %s 与扁平小问 %s，已拦截小问重复计分", std.No, cr.QuestionNo),
					})
					delete(working, ck)
				}
				parent := working[directKey]
				parent.Status = "needs_review"
				note := fmt.Sprintf("检测到模型同时返回母题与扁平小问（%s），已拦截重复小问计分，请人工核对", strings.Join(droppedNos, "、"))
				parent.Comment = joinNonEmptyLines(parent.Comment, note)
				working[directKey] = parent
			}
			continue
		}
		if len(childRows) > 0 {
			for _, k := range childKeys {
				delete(working, k)
			}
			folded := FoldFlatRowsIntoCompositeParent(std, childRows)
			folded.PaperItemID = std.PaperItemID
			pk := standardMapKey(std)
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
	sort.Strings(keys)
	for _, k := range keys {
		row, ok := working[k]
		if !ok || row.PaperItemID != "" || dupNormSet[NormalizeQuestionNo(row.QuestionNo)] || MatchStandard(row.QuestionNo, standards) != nil {
			continue
		}
		if len(row.PartResults) == 0 {
			bareParent := StripQuestionDecor(row.QuestionNo)
			hasFlatChildren := false
			for _, std := range standards {
				if dupNormSet[NormalizeQuestionNo(std.No)] {
					continue
				}
				p := ParseHierarchicalQuestionNo(std.No)
				if p.SubLabel != "" && !dupNormSet[NormalizeQuestionNo(p.ParentNo)] && StripQuestionDecor(p.ParentNo) == bareParent {
					hasFlatChildren = true
					break
				}
			}
			if hasFlatChildren {
				delete(working, k)
			}
			continue
		}
		type pair struct {
			std StandardItem
			pr  GradedPartResult
		}
		var pairs []pair
		for _, pr := range row.PartResults {
			if matched := MatchStandard(row.QuestionNo+pr.PartNo, standards); matched != nil && !dupNormSet[NormalizeQuestionNo(matched.No)] {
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
				AIMeta: m, PaperItemID: p.std.PaperItemID, QuestionNo: p.std.No, Page: row.Page, Pages: row.Pages, AnchorY: row.AnchorY,
				AnswerRegions: row.AnswerRegions, Verdict: p.pr.Verdict, Score: p.pr.Score, MaxScore: maxSc,
				Status: st, StudentAnswerLatex: p.pr.StudentAnswerLatex, StudentSteps: p.pr.StudentSteps,
				StepScores: p.pr.StepScores, ErrorTag: p.pr.ErrorTag, Comment: firstNonEmpty(p.pr.Comment, row.Comment),
			}
			ck := standardMapKey(p.std)
			if ex, exists := working[ck]; exists {
				working[ck] = MergeDuplicateQuestion(ex, childRow)
			} else {
				working[ck] = childRow
			}
		}
	}
	return working, anomalies
}

// ReconcileGrades aligns composite/flat rows, enforces standards, adds missed questions, and applies 2D guardrails.
// When standards is non-empty, unknown/extra question numbers outside the standard whitelist are rejected (#98).
func ReconcileGrades(merged map[string]GradedQuestion, standards []StandardItem) []GradedQuestion {
	rows, _ := ReconcileGradesWithAudit(merged, standards, len(standards) > 0)
	return rows
}

// ReconcileGradesWithAudit reconciles graded rows against standards and returns auditable anomalies (#98).
// When strictFormal is true and standards is non-empty, ONLY questions matching standards are admitted to scoring.
func ReconcileGradesWithAudit(merged map[string]GradedQuestion, standards []StandardItem, strictFormal bool) ([]GradedQuestion, []GradingAnomaly) {
	return reconcileOnPages(merged, standards, strictFormal, nil)
}

// submitted contains actual page numbers, including gaps in mapped submissions.
// Missing model rows alone say nothing about which images were uploaded.
func reconcileOnPages(merged map[string]GradedQuestion, standards []StandardItem, strictFormal bool, submitted map[int]bool) ([]GradedQuestion, []GradingAnomaly) {
	dupNormSet := buildDupNormSet(standards)
	hasDups := len(dupNormSet) > 0
	aligned, anomalies := alignCompositeAndFlatGradesWithAudit(merged, standards, dupNormSet)
	alignedKeys := make([]string, 0, len(aligned))
	for k := range aligned {
		alignedKeys = append(alignedKeys, k)
	}
	sort.Slice(alignedKeys, func(i, j int) bool {
		ra, rb := aligned[alignedKeys[i]], aligned[alignedKeys[j]]
		if (ra.PaperItemID != "") != (rb.PaperItemID != "") {
			return ra.PaperItemID != ""
		}
		if hasDups && ra.Page != rb.Page {
			return ra.Page < rb.Page
		}
		if cmp := CompareQuestionNos(ra.QuestionNo, rb.QuestionNo); cmp != 0 {
			return cmp < 0
		}
		return alignedKeys[i] < alignedKeys[j]
	})

	stdBySlotID := make(map[string]*StandardItem, len(standards))
	stdIdx := make(map[*StandardItem]int, len(standards))
	unmatchedByNorm := make(map[string][]*StandardItem, len(standards))
	for i := range standards {
		stdIdx[&standards[i]] = i
		if standards[i].PaperItemID != "" {
			stdBySlotID[standards[i].PaperItemID] = &standards[i]
		}
		nk := NormalizeQuestionNo(standards[i].No)
		unmatchedByNorm[nk] = append(unmatchedByNorm[nk], &standards[i])
	}
	slotKey := func(no, itemID string, idx int) string {
		k := NormalizeQuestionNo(no)
		if !hasDups {
			return k
		}
		if itemID != "" {
			return "slot:" + itemID
		}
		if idx >= 0 {
			return fmt.Sprintf("idx:%d:%s", idx, k)
		}
		return k
	}

	normMerged := make(map[string]GradedQuestion, len(aligned))
	for _, ak := range alignedKeys {
		row := aligned[ak]
		var std *StandardItem
		if row.PaperItemID != "" {
			std = stdBySlotID[row.PaperItemID]
			if std != nil {
				nk := NormalizeQuestionNo(std.No)
				for idx, item := range unmatchedByNorm[nk] {
					if item == std || (std.PaperItemID != "" && item.PaperItemID == std.PaperItemID) {
						unmatchedByNorm[nk] = append(unmatchedByNorm[nk][:idx], unmatchedByNorm[nk][idx+1:]...)
						break
					}
				}
			}
		}
		if std == nil {
			nk := NormalizeQuestionNo(row.QuestionNo)
			if q := unmatchedByNorm[nk]; hasDups && len(q) > 0 {
				std, unmatchedByNorm[nk] = q[0], q[1:]
			} else {
				std = MatchStandard(row.QuestionNo, standards)
			}
		}
		if strictFormal && len(standards) > 0 && std == nil {
			anomalies = append(anomalies, GradingAnomaly{
				Kind: "unknown_question_no", QuestionNo: row.QuestionNo,
				Score: row.Score, MaxScore: row.MaxScore, Verdict: row.Verdict,
				Detail: fmt.Sprintf("正式试卷标准题单不存在题号「%s」，已拒绝计入总分与错题池", row.QuestionNo),
			})
			continue
		}
		canonNo, matchedIdx := row.QuestionNo, -1
		if std != nil {
			canonNo, row.QuestionNo, matchedIdx = std.No, std.No, stdIdx[std]
			if row.PaperItemID == "" && std.PaperItemID != "" {
				row.PaperItemID = std.PaperItemID
			}
		}
		key := slotKey(canonNo, row.PaperItemID, matchedIdx)
		if strictFormal && len(standards) > 0 && row.SameWindowDuplicateCount > 0 {
			anomalies = append(anomalies, GradingAnomaly{
				Kind: "duplicate_question_no", QuestionNo: canonNo,
				Score: row.Score, MaxScore: row.MaxScore, Verdict: row.Verdict,
				Detail: fmt.Sprintf("正式试卷同窗题号「%s」重复输出 %d 次，已归并并转人工复核", canonNo, row.SameWindowDuplicateCount+1),
			})
			row.Status = "needs_review"
		}
		if ex, ok := normMerged[key]; ok {
			if strictFormal && len(standards) > 0 {
				anomalies = append(anomalies, GradingAnomaly{
					Kind: "duplicate_question_no", QuestionNo: row.QuestionNo,
					Score: row.Score, MaxScore: row.MaxScore, Verdict: row.Verdict,
					Detail: fmt.Sprintf("正式试卷题号「%s」存在重复输出，已归并并转人工复核", canonNo),
				})
			}
			m := MergeDuplicateQuestion(ex, row)
			m.PaperItemID = firstNonEmpty(ex.PaperItemID, row.PaperItemID)
			normMerged[key] = m
		} else {
			normMerged[key] = row
		}
	}
	// Persist answers and omissions in the same order as the paper slots.
	rows := make([]GradedQuestion, 0, len(normMerged)+len(standards))
	seen := make(map[string]bool, len(standards))
	for i := range standards {
		k := slotKey(standards[i].No, standards[i].PaperItemID, i)
		if seen[k] {
			continue
		}
		seen[k] = true
		if row, ok := normMerged[k]; ok {
			checked := CheckStandard(row, &standards[i])
			checked.PaperItemID = firstNonEmpty(row.PaperItemID, standards[i].PaperItemID)
			rows = append(rows, checked)
			delete(normMerged, k)
			continue
		}
		page := standards[i].Page
		missing := page > 0 && submitted != nil && !submitted[page]
		comment := "AI 漏判本题，请人工核对"
		if missing {
			comment = fmt.Sprintf("未检测到第 %d 页答卷（疑似缺页未交），请核对或要求补拍", page)
		}
		rows = append(rows, GradedQuestion{
			PaperItemID: standards[i].PaperItemID, QuestionNo: standards[i].No,
			MaxScore: standards[i].MaxScore, Score: nil, Verdict: "review",
			Status: "needs_review", Comment: comment, HasIncompletePages: missing, Page: 1, Pages: []int{},
			StudentSteps: []string{}, StepScores: []StepScoreItem{},
		})
	}
	extra := make([]GradedQuestion, 0, len(normMerged))
	for _, row := range normMerged {
		extra = append(extra, CheckStandard(row, nil))
	}
	sort.Slice(extra, func(i, j int) bool { return CompareQuestionNos(extra[i].QuestionNo, extra[j].QuestionNo) < 0 })
	return ApplyAnswerRegionGuardrails(append(rows, extra...)), anomalies
}

func GradeSubmission(ctx context.Context, input GradingInput) ([]GradedQuestion, error) {
	merged, err := GradeWindows(ctx, input)
	if err != nil {
		return nil, err
	}
	submitted := make(map[int]bool, len(input.Pages))
	for _, p := range input.Pages {
		submitted[p.Page] = true
	}
	rows, _ := reconcileOnPages(merged, input.Questions, len(input.Questions) > 0, submitted)
	return rows, nil
}
