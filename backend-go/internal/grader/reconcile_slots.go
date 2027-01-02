package grader

import "fmt"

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
	k := NormalizeQuestionNo(no)
	if !s.hasDups {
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
