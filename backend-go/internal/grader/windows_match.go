package grader

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
)

func gradedRowMapKey(row GradedQuestion) string {
	if row.PaperItemID != "" {
		return "slot:" + row.PaperItemID
	}
	return NormalizeQuestionNo(row.QuestionNo)
}

func standardMapKey(std StandardItem) string {
	if std.PaperItemID != "" {
		return "slot:" + std.PaperItemID
	}
	return NormalizeQuestionNo(std.No)
}

func hasDuplicateStandardNos(standards []StandardItem) bool {
	if len(standards) < 2 {
		return false
	}
	seen := make(map[string]bool, len(standards))
	for i := range standards {
		nk := NormalizeQuestionNo(standards[i].No)
		if seen[nk] {
			return true
		}
		seen[nk] = true
	}
	return false
}

func matchStandardByExactSlotID(slotID string, standards []StandardItem) *StandardItem {
	id := strings.TrimSpace(StripNul(slotID))
	if id == "" || len(standards) == 0 {
		return nil
	}
	for i := range standards {
		if standards[i].PaperItemID == id {
			return &standards[i]
		}
	}
	return nil
}

func MatchStandardBySlot(slotID, questionNoRaw string, standards []StandardItem) *StandardItem {
	if len(standards) == 0 {
		return nil
	}
	if hit := matchStandardByExactSlotID(slotID, standards); hit != nil {
		return hit
	}
	if hasDuplicateStandardNos(standards) {
		nk := NormalizeQuestionNo(questionNoRaw)
		var hit *StandardItem
		cnt := 0
		for i := range standards {
			if NormalizeQuestionNo(standards[i].No) == nk {
				hit = &standards[i]
				cnt++
			}
		}
		if cnt == 1 {
			return hit
		}
		return nil
	}
	return MatchStandard(questionNoRaw, standards)
}

var reModulePrefixedNo = regexp.MustCompile(`^m(\d+)-(.+)$`)

func stripModulePrefixNorm(normNo string) (string, bool) {
	m := reModulePrefixedNo.FindStringSubmatch(normNo)
	if len(m) != 3 {
		return "", false
	}
	base := NormalizeQuestionNo(m[2])
	if base == "" {
		return "", false
	}
	return base, true
}

func hasMultiModuleOrDuplicateStandards(standards []StandardItem) bool {
	if hasDuplicateStandardNos(standards) {
		return true
	}
	for i := range standards {
		if _, ok := stripModulePrefixNorm(NormalizeQuestionNo(standards[i].No)); ok {
			return true
		}
	}
	return false
}

type disambigSlot struct {
	slotKey string
	orig    StandardItem
	index   int
}

func disambiguateStandardsForWindow(standards []StandardItem) ([]StandardItem, map[string]disambigSlot, map[string][]disambigSlot, bool) {
	if !hasMultiModuleOrDuplicateStandards(standards) {
		return standards, nil, nil, false
	}
	reserved := make(map[string]bool, len(standards)*2)
	normCount := make(map[string]int, len(standards))
	for _, s := range standards {
		nk := NormalizeQuestionNo(s.No)
		reserved[nk] = true
		normCount[nk]++
	}
	scoped := make([]StandardItem, len(standards))
	synthToSlot := make(map[string]disambigSlot, len(standards)*2)
	slotsByNorm := make(map[string][]disambigSlot, len(standards)*2)
	used := make(map[string]int, len(standards))
	for i, s := range standards {
		nk := NormalizeQuestionNo(s.No)
		sk := nk
		if s.PaperItemID != "" {
			sk = "slot:" + s.PaperItemID
		} else if normCount[nk] > 1 {
			sk = fmt.Sprintf("vslot:%04d", i)
		}
		slot := disambigSlot{slotKey: sk, orig: s, index: i}
		if baseNorm, isMod := stripModulePrefixNorm(nk); isMod {
			slotsByNorm[baseNorm] = append(slotsByNorm[baseNorm], slot)
			slotsByNorm[nk] = append(slotsByNorm[nk], slot)
		} else {
			slotsByNorm[nk] = append(slotsByNorm[nk], slot)
		}
		used[nk]++
		cp := s
		if used[nk] == 1 {
			synthToSlot[nk] = slot
			scoped[i] = cp
			continue
		}
		for seq := used[nk]; ; seq++ {
			candNo := fmt.Sprintf("M%d-%s", seq, s.No)
			candKey := NormalizeQuestionNo(candNo)
			if !reserved[candKey] {
				reserved[candKey] = true
				cp.No = candNo
				synthToSlot[candKey] = slot
				break
			}
		}
		scoped[i] = cp
	}
	return scoped, synthToSlot, slotsByNorm, true
}

func matchWindowRowStandard(questionNo string, occurrence int, standards []StandardItem) (*StandardItem, string) {
	if occurrence >= 2 {
		nk := NormalizeQuestionNo(questionNo)
		if nk != "" {
			candNo := fmt.Sprintf("M%d-%s", occurrence, nk)
			if std := MatchStandard(candNo, standards); std != nil {
				return std, candNo
			}
			if len(standards) == 0 || hasMultiModuleOrDuplicateStandards(standards) {
				return nil, candNo
			}
		}
	}
	return MatchStandard(questionNo, standards), questionNo
}

func matchWindowRowStandardWithSlot(slotID, questionNo string, occurrence int, standards []StandardItem) (*StandardItem, string, []*StandardItem, bool) {
	if hit := matchStandardByExactSlotID(slotID, standards); hit != nil {
		return hit, hit.No, []*StandardItem{hit}, true
	}
	primary, witnessNo, cands := matchWindowRowStandardCandidates(questionNo, occurrence, standards)
	return primary, witnessNo, cands, false
}

func matchWindowRowStandardCandidates(questionNo string, occurrence int, standards []StandardItem) (*StandardItem, string, []*StandardItem) {
	primary, witnessNo := matchWindowRowStandard(questionNo, occurrence, standards)
	nk := NormalizeQuestionNo(questionNo)
	_, hasModPrefix := stripModulePrefixNorm(nk)
	if hasModPrefix || nk == "" || !hasMultiModuleOrDuplicateStandards(standards) {
		if primary != nil {
			return primary, witnessNo, []*StandardItem{primary}
		}
		return nil, witnessNo, nil
	}
	var cands []*StandardItem
	seen := make(map[*StandardItem]bool, len(standards))
	if primary != nil {
		cands = append(cands, primary)
		seen[primary] = true
	}
	for i := range standards {
		if seen[&standards[i]] {
			continue
		}
		if baseQuestionNorm(standards[i].No) == nk {
			cands = append(cands, &standards[i])
			seen[&standards[i]] = true
		}
	}
	return primary, witnessNo, cands
}

func MatchStandard(questionNoRaw string, standards []StandardItem) *StandardItem {
	if len(standards) == 0 {
		return nil
	}
	exactKey := NormalizeQuestionNo(questionNoRaw)
	for i := range standards {
		if NormalizeQuestionNo(standards[i].No) == exactKey {
			return &standards[i]
		}
	}
	bare := StripQuestionDecor(questionNoRaw)
	if bare == "" {
		return nil
	}
	var hit *StandardItem
	hits := 0
	for i := range standards {
		if StripQuestionDecor(standards[i].No) == bare {
			hit = &standards[i]
			hits++
		}
	}
	if hits == 1 {
		return hit
	}
	return nil
}

func SelectStandardsForOnly(only string, standards []StandardItem) []StandardItem {
	if len(standards) == 0 {
		return nil
	}
	if exact := MatchStandard(only, standards); exact != nil {
		return []StandardItem{*exact}
	}
	bare := StripQuestionDecor(only)
	if bare == "" {
		return nil
	}
	reSub := regexp.MustCompile(`^` + regexp.QuoteMeta(bare) + `[(\[.\-_、]`)
	var children []StandardItem
	for _, q := range standards {
		if reSub.MatchString(StripQuestionDecor(q.No)) {
			children = append(children, q)
		}
	}
	if len(children) > 0 {
		return children
	}
	reParent := regexp.MustCompile(`(?:\([^)]*\)|\[[^\]]*\]|[.-]\d+)$`)
	parentBare := reParent.ReplaceAllString(bare, "")
	if parentBare != "" && parentBare != bare {
		if p := MatchStandard(parentBare, standards); p != nil {
			return []StandardItem{*p}
		}
	}
	return nil
}

func MatchStepScoresToRubric(qNo string, stepScores []StepScoreItem, rubric []RubricItem) ([]StepScoreItem, []string) {
	if len(rubric) == 0 {
		return append([]StepScoreItem(nil), stepScores...), nil
	}
	if len(stepScores) == 0 {
		return nil, []string{fmt.Sprintf("第 %s 题存在标准采分点（共 %d 步），必须逐项提交 step_scores（未得分步骤请填 score: 0，不可省略）", qNo, len(rubric))}
	}
	byID := make(map[string]RubricItem, len(rubric))
	byStep := make(map[string][]RubricItem)
	for _, item := range rubric {
		byID[item.ID] = item
		k := NormalizeRubricStep(item.Step)
		byStep[k] = append(byStep[k], item)
	}
	matched := make(map[string]bool)
	var errs []string
	normScores := make([]StepScoreItem, 0, len(stepScores))
	for _, s := range stepScores {
		var target *RubricItem
		if s.StepID != "" {
			t, ok := byID[s.StepID]
			if !ok {
				errs = append(errs, fmt.Sprintf("第 %s 题采分点 stepId「%s」（%s）不在标准 rubric 中，禁止新增幽灵采分点", qNo, s.StepID, s.Step))
				normScores = append(normScores, s)
				continue
			}
			target = &t
			if NormalizeRubricStep(s.Step) != NormalizeRubricStep(target.Step) {
				errs = append(errs, fmt.Sprintf("第 %s 题采分点 stepId「%s」与步骤名称「%s」冲突，标准名称应为「%s」，请修正后重新提交", qNo, target.ID, s.Step, target.Step))
			}
			if matched[target.ID] {
				errs = append(errs, fmt.Sprintf("第 %s 题标准采分点「%s: %s」重复提交", qNo, target.ID, target.Step))
				normScores = append(normScores, s)
				continue
			}
		} else {
			cands := byStep[NormalizeRubricStep(s.Step)]
			if len(cands) == 0 {
				errs = append(errs, fmt.Sprintf("第 %s 题步骤「%s」未匹配到标准 rubric 的任何采分点，请按标准 stepId 与名称提交", qNo, s.Step))
				normScores = append(normScores, s)
				continue
			}
			if len(cands) > 1 {
				ids := make([]string, len(cands))
				for i, c := range cands {
					ids[i] = c.ID
				}
				errs = append(errs, fmt.Sprintf("第 %s 题标准 rubric 存在多个同名步骤「%s」，请明确提交对应 stepId（%s）后重新提交", qNo, s.Step, strings.Join(ids, "、")))
				normScores = append(normScores, s)
				continue
			}
			t := cands[0]
			target = &t
			if matched[target.ID] {
				errs = append(errs, fmt.Sprintf("第 %s 题步骤「%s」与标准采分点重复提交", qNo, s.Step))
				normScores = append(normScores, s)
				continue
			}
		}
		matched[target.ID] = true
		cp := s
		cp.StepID = target.ID
		cp.Step = target.Step
		normScores = append(normScores, cp)
		if !(s.Score >= 0 && s.Score <= s.MaxScore && s.Score <= target.Points && math.Abs(s.MaxScore-target.Points) <= 1e-9) {
			errs = append(errs, fmt.Sprintf("第 %s 题采分点「%s: %s」分数越界或满分(%g)与标准分值(%g)不一致，请核对得分并修正 maxScore 为 %g", qNo, target.ID, target.Step, s.MaxScore, target.Points, target.Points))
		}
	}
	var missing []string
	for _, item := range rubric {
		if !matched[item.ID] {
			missing = append(missing, fmt.Sprintf("%s(%s)", item.ID, item.Step))
		}
	}
	if len(missing) > 0 {
		errs = append(errs, fmt.Sprintf("第 %s 题遗漏标准采分点：%s；未得分步骤须填写 score: 0，不可省略", qNo, strings.Join(missing, "、")))
	}
	return normScores, errs
}

var (
	reOptPrefix      = regexp.MustCompile(`^(?:选择?|选项|答案)\s*[:：]?\s*`)
	reOptEdge        = regexp.MustCompile(`^[（(\[.\s]+|[)）\]\.\s]+$`)
	reOptLettersOnly = regexp.MustCompile(`^[A-H](?:[\s、,，/;；+]+[A-H])*$`)
)

func NormalizeSelectedOption(raw *string) *string {
	if raw == nil {
		return nil
	}
	cleaned := strings.ToUpper(strings.TrimSpace(StripNul(*raw)))
	cleaned = reOptPrefix.ReplaceAllString(cleaned, "")
	cleaned = strings.TrimSpace(reOptEdge.ReplaceAllString(cleaned, ""))
	if cleaned == "" {
		return nil
	}
	if reOptLettersOnly.MatchString(cleaned) {
		if sorted, ok := canonChoiceLetters(cleaned); ok {
			return &sorted
		}
	}
	return &cleaned
}

func ClampSlightlyOutOfBoundsBbox(raw any) *[4]float64 {
	arr, ok := raw.([]any)
	if !ok || len(arr) != 4 {
		return nil
	}
	var b [4]float64
	for i, v := range arr {
		n, ok := toFiniteFloat(v)
		if !ok || n < -5 || n > 1005 {
			return nil
		}
		b[i] = math.Max(0, math.Min(1000, n))
	}
	if b[2] <= b[0]+10 || b[3] <= b[1]+10 {
		return nil
	}
	return &b
}

func toFiniteFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	case json.Number:
		f, err := x.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	default:
		return 0, false
	}
}
