package agent

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var reRelationalClauseSplitter = regexp.MustCompile(`(?:[，,]|\\quad\s*(?:且|并)\s*|\\qquad\s*(?:且|并)\s*|\s*(?:且|并)\s*)`)

func hasRelationalProofSymbol(c string) bool {
	return strings.Contains(c, "\\cong") || strings.Contains(c, "≌") || strings.Contains(c, "≅") ||
		strings.Contains(c, "\\sim") || strings.Contains(c, "∽") ||
		strings.Contains(c, "\\parallel") || strings.Contains(c, "//") ||
		strings.Contains(c, "\\perp") || strings.Contains(c, "⊥")
}

// SplitMathAnswerSegments splits composite multi-part answers like "(1) 见解析；(2) \frac{CE}{DG} = k"
// into cleaned per-part conclusion strings while filtering empty/proof-only placeholders.
func SplitMathAnswerSegments(targetExpr string) []string {
	trimmed := strings.TrimSpace(targetExpr)
	if trimmed == "" {
		return nil
	}
	rawParts := reSubPartSplitter.Split(trimmed, -1)
	seen := make(map[string]bool, len(rawParts)+1)
	var out []string
	addSeg := func(seg string) {
		c := strings.TrimSpace(seg)
		for {
			next := strings.TrimSpace(reLeadingSubLabel.ReplaceAllString(c, ""))
			if next == c {
				break
			}
			c = next
		}
		c = strings.TrimRight(strings.TrimSpace(c), "。.；;,，")
		if c == "" || reProofOnlyText.MatchString(c) {
			return
		}
		if !seen[c] {
			seen[c] = true
			out = append(out, c)
		}
	}
	if len(rawParts) > 1 {
		for _, p := range rawParts {
			addSeg(p)
		}
	}
	addSeg(trimmed)
	return out
}

func exprMatchesCandidate(cand, target string, eq func(a, b string) bool) bool {
	normCand := pyExprToMathLike(cand)
	trimCand := strings.TrimSpace(cand)
	trimTarget := strings.TrimSpace(target)
	if strings.EqualFold(trimCand, trimTarget) || strings.EqualFold(normCand, trimTarget) {
		return true
	}
	if compactMathExpr(trimCand) != "" && strings.EqualFold(compactMathExpr(trimCand), compactMathExpr(trimTarget)) {
		return true
	}
	return eq != nil && (eq(cand, target) || eq(normCand, target))
}

func compactMathExpr(s string) string {
	t := strings.TrimSpace(s)
	t = strings.Trim(t, "$")
	t = strings.ReplaceAll(t, " ", "")
	t = strings.ReplaceAll(t, "\t", "")
	return t
}

// FindFalsified checks whether targetExpr (or any sub-part conclusion inside a composite answer)
// matches any unscoped candidate_expr or algebra expression falsified in this session.
func (s *MathWitnessSession) FindFalsified(targetExpr string, eq func(a, b string) bool) (string, string, bool) {
	return s.FindFalsifiedForSlotOrQuestion("", "", targetExpr, eq)
}

// FindFalsifiedForQuestion checks candidate & algebra falsification scoped to questionNo.
func (s *MathWitnessSession) FindFalsifiedForQuestion(questionNo, targetExpr string, eq func(a, b string) bool) (string, string, bool) {
	return s.FindFalsifiedForSlotOrQuestion("", questionNo, targetExpr, eq)
}

// FindFalsifiedForSlotOrQuestion checks geometry witness and SymPy algebra/step-chain falsifications
// with slot_id-first physical isolation (falling back to multi-level question_no hierarchy when slot_id has no record).
func (s *MathWitnessSession) FindFalsifiedForSlotOrQuestion(slotID, questionNo, targetExpr string, eq func(a, b string) bool) (string, string, bool) {
	if s == nil {
		return "", "", false
	}
	segs := SplitMathAnswerSegments(targetExpr)
	if len(segs) == 0 {
		return "", "", false
	}
	normSlot := normalizeSlotID(slotID)
	normQ := qno.CanonicalSlotNo(questionNo)

	s.mu.Lock()
	snap := make(map[string]string)
	scopedVerified := make(map[string]bool)
	mergeScoped := func(qs *questionWitnessState) {
		if qs == nil {
			return
		}
		for k, ok := range qs.verified {
			if ok {
				scopedVerified[k] = true
			}
		}
		for k, v := range qs.falsified {
			snap[k] = v
		}
	}
	usedSlot := false
	if normSlot != "" {
		if ss := s.bySlot[normSlot]; ss != nil {
			usedSlot = true
			mergeScoped(ss)
			for k, v := range s.falsified {
				if !scopedVerified[k] {
					if _, exists := snap[k]; !exists {
						snap[k] = v
					}
				}
			}
		}
	}
	if !usedSlot {
		if normQ != "" {
			mergeScoped(s.byQuestion[normQ])
			for k, qs := range s.byQuestion {
				if isSubQuestionWitnessKey(k, normQ) {
					mergeScoped(qs)
				}
			}
			for pKey := parentWitnessKey(normQ); pKey != ""; pKey = parentWitnessKey(pKey) {
				mergeScoped(s.byQuestion[pKey])
			}
			for k, v := range s.falsified {
				if !scopedVerified[k] {
					if _, exists := snap[k]; !exists {
						snap[k] = v
					}
				}
			}
		} else {
			for k, v := range s.falsified {
				snap[k] = v
			}
		}
	}
	s.mu.Unlock()

	for _, seg := range segs {
		for cand, detail := range snap {
			if exprMatchesCandidate(cand, seg, eq) {
				return cand, fmt.Sprintf("candidate=%s, counterexample=%s", cand, detail), true
			}
		}
	}
	return s.FindAlgebraFalsifiedForSlotOrQuestion(slotID, questionNo, targetExpr, eq)
}

// IsAnswerVerified checks unscoped expression binding with a valid cryptographic receipt.
func (s *MathWitnessSession) IsAnswerVerified(targetExpr string, eq func(a, b string) bool) bool {
	return s.IsAnswerVerifiedForSlotOrQuestion("", "", targetExpr, eq)
}

// IsAnswerVerifiedForQuestion enforces strict per-question isolation for verified values/propositions.
func (s *MathWitnessSession) IsAnswerVerifiedForQuestion(questionNo, targetExpr string, eq func(a, b string) bool) bool {
	return s.IsAnswerVerifiedForSlotOrQuestion("", questionNo, targetExpr, eq)
}

// IsAnswerVerifiedForSlotOrQuestion enforces strict slot_id-first physical isolation (falling back
// to questionNo only when slot_id has no recorded bucket) and blocks any algebra-falsified answer.
func (s *MathWitnessSession) IsAnswerVerifiedForSlotOrQuestion(slotID, questionNo, targetExpr string, eq func(a, b string) bool) bool {
	if s == nil {
		return false
	}
	if _, _, algHit := s.FindAlgebraFalsifiedForSlotOrQuestion(slotID, questionNo, targetExpr, eq); algHit {
		return false
	}
	normSlot := normalizeSlotID(slotID)
	normQ := qno.CanonicalSlotNo(questionNo)

	s.mu.Lock()
	var (
		hasReceipt   bool
		propFalsif   bool
		verifiedSnap []string
		proofOK      bool
	)
	propFalsif = s.isSlotOrQuestionPropFalsifiedLocked(normSlot, normQ)
	usedSlot := false
	if normSlot != "" {
		if ss := s.bySlot[normSlot]; ss != nil {
			usedSlot = true
			hasReceipt = ss.hasValidReceipt
			if ss.hasProofReceipt && ss.verifiedPropositions > 0 {
				proofOK = true
			}
			verifiedSnap = make([]string, 0, len(ss.verified))
			for k, ok := range ss.verified {
				if ok {
					verifiedSnap = append(verifiedSnap, k)
				}
			}
		}
	}
	if !usedSlot {
		if normQ != "" {
			verSet := make(map[string]bool)
			mergeVer := func(qs *questionWitnessState) {
				if qs == nil {
					return
				}
				if qs.hasValidReceipt {
					hasReceipt = true
				}
				for k, ok := range qs.verified {
					if ok {
						verSet[k] = true
					}
				}
				if qs.hasProofReceipt && qs.verifiedPropositions > 0 {
					proofOK = true
				}
			}
			mergeVer(s.byQuestion[normQ])
			for k, qs := range s.byQuestion {
				if isSubQuestionWitnessKey(k, normQ) {
					mergeVer(qs)
				}
			}
			if len(verSet) > 0 {
				verifiedSnap = make([]string, 0, len(verSet))
				for k := range verSet {
					verifiedSnap = append(verifiedSnap, k)
				}
			} else if !hasReceipt && len(s.byQuestion) == 0 && len(s.bySlot) == 0 {
				hasReceipt = s.unscopedValidReceipt
				verifiedSnap = make([]string, 0, len(s.verified))
				for k, ok := range s.verified {
					if ok {
						verifiedSnap = append(verifiedSnap, k)
					}
				}
				proofOK = s.expectedQuestionCount == 1 && s.unscopedProofReceipt && s.unscopedPropsOK > 0
			}
		} else if normSlot == "" {
			hasReceipt = s.unscopedValidReceipt
			verifiedSnap = make([]string, 0, len(s.verified))
			for k, ok := range s.verified {
				if ok {
					verifiedSnap = append(verifiedSnap, k)
				}
			}
			proofOK = len(s.byQuestion) == 0 && len(s.bySlot) == 0 && s.expectedQuestionCount == 1 && s.unscopedProofReceipt && s.unscopedPropsOK > 0
		}
	}
	s.mu.Unlock()

	if !hasReceipt || propFalsif {
		return false
	}
	trimmed := strings.TrimSpace(targetExpr)
	if trimmed == "" {
		return false
	}
	rawParts := reSubPartSplitter.Split(trimmed, -1)
	var valueSegs []string
	hasRelationalProofSeg := false
	var collectSeg func(raw string)
	collectSeg = func(raw string) {
		c := strings.TrimSpace(raw)
		for {
			next := strings.TrimSpace(reLeadingSubLabel.ReplaceAllString(c, ""))
			if next == c {
				break
			}
			c = next
		}
		c = strings.TrimRight(strings.TrimSpace(c), "。.；;,，")
		if c == "" || reProofOnlyText.MatchString(c) {
			hasRelationalProofSeg = true
			return
		}
		if hasRelationalProofSymbol(c) {
			if subClauses := reRelationalClauseSplitter.Split(c, -1); len(subClauses) > 1 {
				for _, sc := range subClauses {
					if strings.TrimSpace(sc) != "" {
						collectSeg(sc)
					}
				}
				return
			}
			hasRelationalProofSeg = true
			return
		}
		valueSegs = append(valueSegs, c)
	}
	for _, p := range rawParts {
		if strings.TrimSpace(p) != "" {
			collectSeg(p)
		}
	}
	if hasRelationalProofSeg && !proofOK {
		return false
	}
	if len(valueSegs) == 0 {
		return hasRelationalProofSeg && proofOK
	}
	if len(verifiedSnap) == 0 {
		return false
	}
	for _, seg := range valueSegs {
		matched := false
		for _, cand := range verifiedSnap {
			if exprMatchesCandidate(cand, seg, eq) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func pyExprToMathLike(expr string) string {
	s := strings.TrimSpace(expr)
	s = strings.ReplaceAll(s, "**", "^")
	s = strings.ReplaceAll(s, "math.", "")
	return s
}
