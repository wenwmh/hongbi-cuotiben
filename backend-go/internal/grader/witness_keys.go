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
	return isSolvedAnswerWitnessVerifiedForSlot(winWitness, "", rawNo, witnessNo, answerLatex, isSingleBaseInWin, knownModNums)
}

func isSolvedAnswerWitnessVerifiedForSlot(
	winWitness *agent.MathWitnessSession,
	slotID, rawNo, witnessNo, answerLatex string,
	isSingleBaseInWin bool,
	knownModNums []int,
) bool {
	if winWitness == nil {
		return false
	}
	if winWitness.IsAnswerVerifiedForSlotOrQuestion(slotID, witnessNo, answerLatex, CanonValueEqual) {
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
		if winWitness.IsSlotOrQuestionPropositionFalsified(slotID, ck) {
			return false
		}
		if _, _, hit := winWitness.FindFalsifiedForSlotOrQuestion(slotID, ck, answerLatex, CanonValueEqual); hit {
			return false
		}
		if winWitness.HasValidReceiptForSlotOrQuestion(slotID, ck) {
			receiptKeys = append(receiptKeys, ck)
		}
	}
	if len(receiptKeys) != 1 {
		return false
	}
	return winWitness.IsAnswerVerifiedForSlotOrQuestion(slotID, receiptKeys[0], answerLatex, CanonValueEqual)
}

func findStepChainFalsified(witness *agent.MathWitnessSession, slotID, witnessNo string, steps []string) (string, string, bool) {
	for _, st := range steps {
		trimmed := strings.TrimSpace(StripNul(st))
		if trimmed == "" {
			continue
		}
		if cand, detail, hit := witness.FindFalsifiedForSlotOrQuestion(slotID, witnessNo, trimmed, CanonValueEqual); hit && strings.Contains(detail, "verify_step_chain") {
			return cand, detail, true
		}
	}
	return "", "", false
}

func validateGradeRowWitnessFalsification(
	r *rawGradeRow,
	witness *agent.MathWitnessSession,
	slotID string,
	slotBound bool,
	witnessNo string,
	isSingleBaseInWin bool,
	knownModNums []int,
	stdCands []*StandardItem,
) error {
	if witness == nil || r.NeedsReview {
		return nil
	}
	var witnessKeys []string
	if slotBound && slotID != "" {
		witnessKeys = []string{witnessNo}
	} else {
		witnessKeys = collectWindowFalsificationKeys(r.QuestionNo, witnessNo, isSingleBaseInWin, knownModNums, stdCands)
	}
	if r.Verdict == "correct" {
		for _, wk := range witnessKeys {
			if witness.IsSlotOrQuestionPropositionFalsified(slotID, wk) {
				return fmt.Errorf("第 %s 题存在已被沙箱证伪的几何命题，禁止在 needs_review=false 下直接判为 correct", r.QuestionNo)
			}
			if _, detail, hit := witness.FindFalsifiedForSlotOrQuestion(slotID, wk, r.StudentAnswerLatex, CanonValueEqual); hit {
				return fmt.Errorf("第 %s 题学生答案「%s」已被沙箱反例证伪（%s），禁止在 needs_review=false 下直接判为 correct", r.QuestionNo, r.StudentAnswerLatex, detail)
			}
			if _, detail, hit := findStepChainFalsified(witness, slotID, wk, r.StudentSteps); hit {
				return fmt.Errorf("第 %s 题学生推导步骤已被沙箱反例证伪（%s），禁止在 needs_review=false 下直接判为 correct", r.QuestionNo, detail)
			}
		}
	}
	for _, pr := range r.PartResults {
		if pr.Verdict != "correct" {
			continue
		}
		pAns := firstNonEmpty(pr.StudentAnswerLatex, pr.StudentAnswerAlt)
		pNo := firstNonEmpty(pr.PartNo, pr.PartNoAlt)
		pSlot := strings.TrimSpace(StripNul(firstNonEmpty(pr.PartID, pr.PartIDAlt)))
		pSteps := pr.StudentSteps
		if len(pSteps) == 0 {
			pSteps = pr.StudentStepsAlt
		}
		for _, wk := range witnessKeys {
			partWitnessNo := formatPartWitnessNo(wk, pNo)
			if err := checkPartWitnessFalsification(witness, r.QuestionNo, pNo, slotID, pSlot, wk, partWitnessNo, pAns, pSteps); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkPartWitnessFalsification(
	witness *agent.MathWitnessSession,
	qNo, pNo, parentSlotID, partSlotID, wk, partWitnessNo, pAns string,
	pSteps []string,
) error {
	pairs := [][2]string{{parentSlotID, wk}}
	if partWitnessNo != "" {
		pairs = append(pairs, [2]string{parentSlotID, partWitnessNo})
	}
	if partSlotID != "" {
		pairs = append(pairs, [2]string{partSlotID, firstNonEmpty(partWitnessNo, wk)})
	}
	for _, pair := range pairs {
		sid, key := pair[0], pair[1]
		if witness.IsSlotOrQuestionPropositionFalsified(sid, key) {
			return fmt.Errorf("第 %s 题小问 %s 存在已被沙箱证伪的几何命题，禁止在 needs_review=false 下将该小问判为 correct", qNo, pNo)
		}
		if _, detail, hit := witness.FindFalsifiedForSlotOrQuestion(sid, key, pAns, CanonValueEqual); hit {
			return fmt.Errorf("第 %s 题小问 %s 学生答案「%s」已被沙箱反例证伪（%s），禁止在 needs_review=false 下将该小问判为 correct", qNo, pNo, pAns, detail)
		}
		if _, detail, hit := findStepChainFalsified(witness, sid, key, pSteps); hit {
			return fmt.Errorf("第 %s 题小问 %s 推导步骤已被沙箱反例证伪（%s），禁止在 needs_review=false 下将该小问判为 correct", qNo, pNo, detail)
		}
	}
	return nil
}

func validateRecheckWitnessFalsification(out *rawRecheckOutput, slotID, questionNo string, witness *agent.MathWitnessSession) error {
	if witness == nil {
		return nil
	}
	if out.Verdict == "correct" {
		if witness.IsSlotOrQuestionPropositionFalsified(slotID, questionNo) {
			return wrapRecheckValidationErr("第 %s 题存在已被沙箱证伪的几何命题，请重新核实或改判", questionNo)
		}
		if _, detail, hit := witness.FindFalsifiedForSlotOrQuestion(slotID, questionNo, out.Reading, CanonValueEqual); hit {
			return wrapRecheckValidationErr("复核认定的答案「%s」已被沙箱反例证伪（%s），请重新核实或改判", out.Reading, detail)
		}
	}
	for _, pr := range out.PartResults {
		if pr.Verdict != "correct" {
			continue
		}
		pAns := firstNonEmpty(pr.StudentAnswerLatex, pr.StudentAnswerAlt)
		pNo := firstNonEmpty(pr.PartNo, pr.PartNoAlt)
		pSlot := strings.TrimSpace(StripNul(firstNonEmpty(pr.PartID, pr.PartIDAlt)))
		partWitnessNo := formatPartWitnessNo(questionNo, pNo)
		pairs := [][2]string{{slotID, questionNo}}
		if partWitnessNo != "" {
			pairs = append(pairs, [2]string{slotID, partWitnessNo})
		}
		if pSlot != "" {
			pairs = append(pairs, [2]string{pSlot, firstNonEmpty(partWitnessNo, questionNo)})
		}
		for _, pair := range pairs {
			sid, key := pair[0], pair[1]
			if witness.IsSlotOrQuestionPropositionFalsified(sid, key) {
				return wrapRecheckValidationErr("复核认定的小问 %s 存在已被沙箱证伪的几何命题，请重新核实或改判", pNo)
			}
			if _, detail, hit := witness.FindFalsifiedForSlotOrQuestion(sid, key, pAns, CanonValueEqual); hit {
				return wrapRecheckValidationErr("复核认定的小问 %s 答案「%s」已被沙箱反例证伪（%s），请重新核实或改判", pNo, pAns, detail)
			}
		}
	}
	return nil
}
