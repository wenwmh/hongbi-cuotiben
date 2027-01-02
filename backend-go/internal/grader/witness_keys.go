package grader

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

// formatPartWitnessNo joins a parent question number with a sub-question label into a
// canonical witness key, wrapping bare numeric sub-part labels like "2" or "2." into "(2)"
// so "23" + "2" becomes "23(2)" instead of colliding with "232".
func formatPartWitnessNo(parentNo, rawPartNo string) string {
	parent := NormalizeQuestionNo(parentNo)
	part := NormalizeQuestionNo(rawPartNo)
	if parent == "" || part == "" {
		return ""
	}
	if strings.HasPrefix(part, parent+"(") || strings.HasPrefix(part, parent+".") {
		return part
	}
	allDigits := true
	for i := 0; i < len(part); i++ {
		if part[i] < '0' || part[i] > '9' {
			allDigits = false
			break
		}
	}
	if allDigits {
		return parent + "(" + part + ")"
	}
	return parent + part
}

func extractModuleNumber(rawNo string) (int, bool) {
	nk := NormalizeQuestionNo(rawNo)
	m := reModulePrefixedNo.FindStringSubmatch(nk)
	if len(m) != 3 {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

func baseQuestionNorm(rawNo string) string {
	nk := NormalizeQuestionNo(rawNo)
	if base, ok := stripModulePrefixNorm(nk); ok {
		return base
	}
	return nk
}

func analyzeWindowQuestionNos(rawNos []string) (map[string]int, []int) {
	baseCount := make(map[string]int, len(rawNos))
	modSet := make(map[int]bool)
	for _, raw := range rawNos {
		clean := strings.TrimSpace(StripNul(raw))
		if b := baseQuestionNorm(clean); b != "" {
			baseCount[b]++
		}
		if k, ok := extractModuleNumber(clean); ok {
			modSet[k] = true
		}
	}
	knownMods := make([]int, 0, len(modSet))
	for k := range modSet {
		knownMods = append(knownMods, k)
	}
	sort.Ints(knownMods)
	return baseCount, knownMods
}

func collectWindowFalsificationKeys(
	rawNo, witnessNo string,
	isSingleBaseInWin bool,
	knownModNums []int,
	stdCands []*StandardItem,
) []string {
	seen := make(map[string]bool)
	var keys []string
	add := func(k string) {
		nk := NormalizeQuestionNo(k)
		if nk == "" || seen[nk] {
			return
		}
		seen[nk] = true
		keys = append(keys, k)
	}
	add(witnessNo)
	if !isSingleBaseInWin {
		return keys
	}
	add(rawNo)
	for _, cand := range stdCands {
		if cand != nil {
			add(cand.No)
		}
	}
	normNo := NormalizeQuestionNo(rawNo)
	if base, isMod := stripModulePrefixNorm(normNo); isMod {
		add(base)
		return keys
	}
	if normNo == "" {
		return keys
	}
	for _, k := range knownModNums {
		add(fmt.Sprintf("M%d-%s", k, normNo))
	}
	if len(stdCands) <= 1 {
		for k := 1; k <= 8; k++ {
			add(fmt.Sprintf("M%d-%s", k, normNo))
		}
	}
	return keys
}

func isSolvedAnswerWitnessVerified(
	winWitness *agent.MathWitnessSession,
	rawNo, witnessNo, answerLatex string,
	isSingleBaseInWin bool,
	knownModNums []int,
) bool {
	if winWitness == nil {
		return false
	}
	if winWitness.IsAnswerVerifiedForQuestion(witnessNo, answerLatex, CanonValueEqual) {
		return true
	}
	if !isSingleBaseInWin {
		return false
	}
	normNo := NormalizeQuestionNo(rawNo)
	if normNo == "" {
		return false
	}
	if _, hasMod := stripModulePrefixNorm(normNo); hasMod {
		return false
	}
	candidates := knownModNums
	if len(candidates) == 0 {
		candidates = []int{1, 2, 3, 4, 5, 6, 7, 8}
	}
	var receiptKeys []string
	for _, k := range candidates {
		ck := fmt.Sprintf("M%d-%s", k, normNo)
		if winWitness.IsQuestionPropositionFalsified(ck) {
			return false
		}
		if _, _, hit := winWitness.FindFalsifiedForQuestion(ck, answerLatex, CanonValueEqual); hit {
			return false
		}
		if winWitness.HasValidReceiptForQuestion(ck) {
			receiptKeys = append(receiptKeys, ck)
		}
	}
	if len(receiptKeys) != 1 {
		return false
	}
	return winWitness.IsAnswerVerifiedForQuestion(receiptKeys[0], answerLatex, CanonValueEqual)
}

func validateGradeRowWitnessFalsification(
	r *rawGradeRow,
	witness *agent.MathWitnessSession,
	witnessNo string,
	isSingleBaseInWin bool,
	knownModNums []int,
	stdCands []*StandardItem,
) error {
	if witness == nil || r.NeedsReview {
		return nil
	}
	witnessKeys := collectWindowFalsificationKeys(r.QuestionNo, witnessNo, isSingleBaseInWin, knownModNums, stdCands)
	if r.Verdict == "correct" {
		for _, wk := range witnessKeys {
			if witness.IsQuestionPropositionFalsified(wk) {
				return fmt.Errorf("第 %s 题存在已被 verify_geometry_numeric 数值反例证伪的几何命题，禁止在 needs_review=false 下直接判为 correct", r.QuestionNo)
			}
			if _, detail, hit := witness.FindFalsifiedForQuestion(wk, r.StudentAnswerLatex, CanonValueEqual); hit {
				return fmt.Errorf("第 %s 题学生答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），禁止在 needs_review=false 下直接判为 correct", r.QuestionNo, r.StudentAnswerLatex, detail)
			}
		}
	}
	for _, pr := range r.PartResults {
		if pr.Verdict != "correct" {
			continue
		}
		pAns := firstNonEmpty(pr.StudentAnswerLatex, pr.StudentAnswerAlt)
		pNo := firstNonEmpty(pr.PartNo, pr.PartNoAlt)
		for _, wk := range witnessKeys {
			partWitnessNo := formatPartWitnessNo(wk, pNo)
			if witness.IsQuestionPropositionFalsified(wk) || (partWitnessNo != "" && witness.IsQuestionPropositionFalsified(partWitnessNo)) {
				return fmt.Errorf("第 %s 题小问 %s 存在已被 verify_geometry_numeric 数值反例证伪的几何命题，禁止在 needs_review=false 下将该小问判为 correct", r.QuestionNo, pNo)
			}
			if _, detail, hit := witness.FindFalsifiedForQuestion(wk, pAns, CanonValueEqual); hit {
				return fmt.Errorf("第 %s 题小问 %s 学生答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），禁止在 needs_review=false 下将该小问判为 correct", r.QuestionNo, pNo, pAns, detail)
			}
			if partWitnessNo != "" {
				if _, detail, hit := witness.FindFalsifiedForQuestion(partWitnessNo, pAns, CanonValueEqual); hit {
					return fmt.Errorf("第 %s 题小问 %s 学生答案「%s」已被 verify_geometry_numeric 数值反例证伪（%s），禁止在 needs_review=false 下将该小问判为 correct", r.QuestionNo, pNo, pAns, detail)
				}
			}
		}
	}
	return nil
}
