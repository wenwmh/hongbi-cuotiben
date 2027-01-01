package agent

import (
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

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
	if strings.EqualFold(strings.TrimSpace(cand), target) || strings.EqualFold(normCand, target) {
		return true
	}
	return eq != nil && (eq(cand, target) || eq(normCand, target))
}

// FindFalsified checks whether targetExpr (or any sub-part conclusion inside a composite answer)
// matches any unscoped candidate_expr that was falsified by a valid numerical counterexample.
func (s *MathWitnessSession) FindFalsified(targetExpr string, eq func(a, b string) bool) (string, string, bool) {
	return s.FindFalsifiedForQuestion("", targetExpr, eq)
}

// FindFalsifiedForQuestion checks candidate falsification strictly scoped to questionNo.
// When questionNo is non-empty and has its own scoped state, only that question's falsified set is checked.
// When questionNo has no scoped entry, the unscoped pool is consulted ONLY if no scoped calls exist in the session.
func (s *MathWitnessSession) FindFalsifiedForQuestion(questionNo, targetExpr string, eq func(a, b string) bool) (string, string, bool) {
	if s == nil {
		return "", "", false
	}
	segs := SplitMathAnswerSegments(targetExpr)
	if len(segs) == 0 {
		return "", "", false
	}
	normQ := qno.CanonicalSlotNo(questionNo)
	s.mu.Lock()
	var snap map[string]string
	var srcMap map[string]string
	if normQ != "" {
		if qs := s.byQuestion[normQ]; qs != nil {
			srcMap = qs.falsified
		} else if len(s.byQuestion) == 0 {
			srcMap = s.falsified
		}
	} else {
		srcMap = s.falsified
	}
	if len(srcMap) > 0 {
		snap = make(map[string]string, len(srcMap))
		for k, v := range srcMap {
			snap[k] = v
		}
	}
	s.mu.Unlock()
	if len(snap) == 0 {
		return "", "", false
	}

	for _, seg := range segs {
		for cand, detail := range snap {
			if exprMatchesCandidate(cand, seg, eq) {
				return cand, fmt.Sprintf("candidate=%s, counterexample=%s", cand, detail), true
			}
		}
	}
	return "", "", false
}

// IsAnswerVerified checks unscoped expression binding: returns true ONLY when the session holds
// a valid unscoped cryptographic receipt AND every verifiable numeric/algebraic sub-conclusion of targetExpr
// matches a verified unscoped candidate_expr in this session.
// Pure proof conclusions require a question-scoped receipt via IsAnswerVerifiedForQuestion or an
// explicit single-question window (SetWindowQuestionCount(1)).
func (s *MathWitnessSession) IsAnswerVerified(targetExpr string, eq func(a, b string) bool) bool {
	return s.IsAnswerVerifiedForQuestion("", targetExpr, eq)
}

// IsAnswerVerifiedForQuestion enforces strict per-question isolation for both verified values/propositions
// and falsified proposition locks. Composite "proof + value" answers require BOTH a passing proof receipt
// AND every numeric/algebraic segment matched against verified candidates.
func (s *MathWitnessSession) IsAnswerVerifiedForQuestion(questionNo, targetExpr string, eq func(a, b string) bool) bool {
	if s == nil {
		return false
	}
	normQ := qno.CanonicalSlotNo(questionNo)
	s.mu.Lock()
	var (
		hasReceipt   bool
		propFalsif   bool
		verifiedSnap []string
		proofOK      bool
	)
	if normQ != "" {
		if qs := s.byQuestion[normQ]; qs != nil {
			hasReceipt = qs.hasValidReceipt
			propFalsif = qs.propositionFalsified
			verifiedSnap = make([]string, 0, len(qs.verified))
			for k, ok := range qs.verified {
				if ok {
					verifiedSnap = append(verifiedSnap, k)
				}
			}
			proofOK = qs.hasProofReceipt && qs.verifiedPropositions > 0
		} else if len(s.byQuestion) == 0 {
			hasReceipt = s.unscopedValidReceipt
			propFalsif = s.unscopedPropFalsified
			verifiedSnap = make([]string, 0, len(s.verified))
			for k, ok := range s.verified {
				if ok {
					verifiedSnap = append(verifiedSnap, k)
				}
			}
			proofOK = s.expectedQuestionCount == 1 && s.unscopedProofReceipt && s.unscopedPropsOK > 0
		}
	} else {
		hasReceipt = s.unscopedValidReceipt
		propFalsif = s.unscopedPropFalsified
		verifiedSnap = make([]string, 0, len(s.verified))
		for k, ok := range s.verified {
			if ok {
				verifiedSnap = append(verifiedSnap, k)
			}
		}
		proofOK = len(s.byQuestion) == 0 && s.expectedQuestionCount == 1 && s.unscopedProofReceipt && s.unscopedPropsOK > 0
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
	collectSeg := func(raw string) {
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
		if strings.Contains(c, "\\cong") || strings.Contains(c, "≌") || strings.Contains(c, "≅") ||
			strings.Contains(c, "\\sim") || strings.Contains(c, "∽") || strings.Contains(c, "\\parallel") || strings.Contains(c, "//") || strings.Contains(c, "\\perp") || strings.Contains(c, "⊥") {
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
