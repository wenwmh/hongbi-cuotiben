package grader

import (
	"fmt"
	"strings"
)

type reconcileSlotIndex struct {
	standards      []StandardItem
	stdBySlotID    map[string]int
	exactByNorm    map[string][]int
	baseByNorm     map[string][]int
	used           []bool
	hasDups        bool
	hasMultiModule bool
}

func newReconcileSlotIndex(standards []StandardItem, hasDups bool) *reconcileSlotIndex {
	idx := &reconcileSlotIndex{
		standards:      standards,
		stdBySlotID:    make(map[string]int, len(standards)),
		exactByNorm:    make(map[string][]int, len(standards)),
		baseByNorm:     make(map[string][]int, len(standards)),
		used:           make([]bool, len(standards)),
		hasDups:        hasDups,
		hasMultiModule: hasMultiModuleOrDuplicateStandards(standards),
	}
	for i := range standards {
		if standards[i].PaperItemID != "" {
			idx.stdBySlotID[standards[i].PaperItemID] = i
		}
		nk := NormalizeQuestionNo(standards[i].No)
		idx.exactByNorm[nk] = append(idx.exactByNorm[nk], i)
		if baseNorm, isMod := stripModulePrefixNorm(nk); isMod {
			idx.baseByNorm[baseNorm] = append(idx.baseByNorm[baseNorm], i)
		} else {
			idx.baseByNorm[nk] = append(idx.baseByNorm[nk], i)
		}
	}
	return idx
}

func (s *reconcileSlotIndex) match(row GradedQuestion) (*StandardItem, int) {
	if row.PaperItemID != "" {
		if i, ok := s.stdBySlotID[row.PaperItemID]; ok {
			s.used[i] = true
			return &s.standards[i], i
		}
	}
	nk := NormalizeQuestionNo(row.QuestionNo)
	if list := s.exactByNorm[nk]; len(list) > 0 {
		for _, i := range list {
			if !s.used[i] {
				s.used[i] = true
				return &s.standards[i], i
			}
		}
	}
	if s.hasMultiModule {
		if list := s.baseByNorm[nk]; len(list) > 0 {
			for _, i := range list {
				if !s.used[i] {
					s.used[i] = true
					return &s.standards[i], i
				}
			}
		}
	}
	if std := MatchStandard(row.QuestionNo, s.standards); std != nil {
		for i := range s.standards {
			if &s.standards[i] == std {
				return std, i
			}
		}
	}
	return nil, -1
}

func (s *reconcileSlotIndex) slotKey(no, itemID string, idx int) string {
	if itemID != "" {
		return "slot:" + itemID
	}
	k := NormalizeQuestionNo(no)
	if !s.hasDups {
		return k
	}
	if idx >= 0 {
		return fmt.Sprintf("idx:%d:%s", idx, k)
	}
	return k
}

func buildCompositeStandardsByNorm(standards []StandardItem) map[string][]StandardItem {
	byNorm := make(map[string][]StandardItem)
	for _, s := range standards {
		if len(s.Parts) == 0 {
			continue
		}
		nk := NormalizeQuestionNo(s.No)
		byNorm[nk] = append(byNorm[nk], s)
	}
	return byNorm
}

func isUniqueCompositePageMatch(std StandardItem, rowPage int, peers []StandardItem) bool {
	if std.Page <= 0 || rowPage <= 0 || std.Page != rowPage {
		return false
	}
	matches := 0
	for _, p := range peers {
		if p.Page <= 0 {
			return false
		}
		if p.Page == rowPage {
			matches++
		}
	}
	return matches == 1
}

func matchesCompositeParentRow(
	std StandardItem,
	row GradedQuestion,
	dupNormSet map[string]bool,
	compositeByNorm map[string][]StandardItem,
) bool {
	if std.PaperItemID != "" && row.PaperItemID == std.PaperItemID {
		return true
	}
	if row.PaperItemID != "" {
		return false
	}
	if MatchStandard(row.QuestionNo, []StandardItem{std}) == nil {
		return false
	}
	nk := NormalizeQuestionNo(std.No)
	if !dupNormSet[nk] {
		return true
	}
	if len(row.PartResults) == 0 {
		return false
	}
	peers := compositeByNorm[nk]
	return len(peers) == 1 || isUniqueCompositePageMatch(std, row.Page, peers)
}

func matchesCompositeFlatChildRow(
	std StandardItem,
	row GradedQuestion,
	standards []StandardItem,
	dupNormSet map[string]bool,
	compositeByNorm map[string][]StandardItem,
) bool {
	parsed := ParseHierarchicalQuestionNo(row.QuestionNo)
	if parsed.SubLabel == "" || MatchStandard(parsed.ParentNo, []StandardItem{std}) == nil {
		return false
	}
	if row.PaperItemID != "" {
		return std.PaperItemID != "" && row.PaperItemID == std.PaperItemID
	}
	if MatchStandard(row.QuestionNo, standards) != nil {
		return false
	}
	nk := NormalizeQuestionNo(std.No)
	if !dupNormSet[nk] {
		return true
	}
	peers := compositeByNorm[nk]
	return len(peers) == 1 || isUniqueCompositePageMatch(std, row.Page, peers)
}

func buildExpandedFlatChildRow(row GradedQuestion, std StandardItem, pr GradedPartResult, meta *AIMeta) GradedQuestion {
	maxSc := pr.MaxScore
	if maxSc <= 0 {
		maxSc = std.MaxScore
	}
	st := "ok"
	if row.Status == "needs_review" || row.PrimaryStatus == "needs_review" || row.HardGateReason != "" || pr.Verdict == "review" || pr.Score == nil {
		st = "needs_review"
	}
	hardReason := row.HardGateReason
	if st == "needs_review" && hardReason == "" && row.PrimaryStatus != "needs_review" {
		hardReason = "expanded_part_needs_review"
	}
	comment := firstNonEmpty(pr.Comment, row.Comment)
	if strings.Contains(row.Comment, CrossWindowReviewNote) && !strings.Contains(comment, CrossWindowReviewNote) {
		comment = joinNonEmptyLines(comment, CrossWindowReviewNote)
	}
	var alts []ReadingOption
	if len(row.Alternatives) > 0 {
		alts = append([]ReadingOption(nil), row.Alternatives...)
	}
	var dropped []int
	if len(row.DroppedPages) > 0 {
		dropped = append([]int(nil), row.DroppedPages...)
	}
	return GradedQuestion{
		AIMeta: meta, PaperItemID: std.PaperItemID, QuestionNo: std.No, Page: row.Page, Pages: row.Pages, AnchorY: row.AnchorY,
		AnswerRegions: row.AnswerRegions, Verdict: pr.Verdict, Score: pr.Score, MaxScore: maxSc,
		Status: st, PrimaryStatus: row.PrimaryStatus, HardGateReason: hardReason,
		QuestionToTeacher: row.QuestionToTeacher, Alternatives: alts,
		HasIncompletePages: row.HasIncompletePages, PageOverflowed: row.PageOverflowed,
		DroppedPages: dropped, SameWindowDuplicateCount: row.SameWindowDuplicateCount,
		StudentAnswerLatex: pr.StudentAnswerLatex, StudentSteps: pr.StudentSteps,
		StepScores: pr.StepScores, ErrorTag: pr.ErrorTag, Comment: comment,
	}
}
