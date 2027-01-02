package agent

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var (
	reChoiceOnlyAnswer = regexp.MustCompile(`(?i)^(?:选\s*)?[A-H](?:[\s,，、]*[A-H])*$`)
	reConclusionMarker = regexp.MustCompile(`(?:所以|故|因此|综上(?:所述)?|从而|即|解得|可得|答案为|答案[:：]|∴|\\therefore)`)
	reMathInlineSpan   = regexp.MustCompile(`(?s)\$\$(.+?)\$\$|\$([^$\n]+?)\$|\\\((.+?)\\\)|\\\[(.+?)\\\]`)
	reClauseTrailing   = regexp.MustCompile(`^[\s:：,，;；=]*([^\n。；;，,！!]+?)(?:[。；;，,！!]|$)`)
	reHasMathContent   = regexp.MustCompile(`[0-9=<>≤≥\\+\-*/^()]`)
)

// RecordAlgebraEquivalence records the deterministic result of a /math/verify equivalence check
// with strict slot_id-first physical isolation.
// When equivalent==false, unverified candidate expressions are marked falsified until a non-tautological
// equivalence check proves them equivalent; trivial self-tautologies (lhs == rhs) never clear falsifications.
func (s *MathWitnessSession) RecordAlgebraEquivalence(
	slotID, questionNo, lhs, rhs string,
	equivalent bool,
	reason string,
) {
	if s == nil {
		return
	}
	lTrim := strings.TrimSpace(lhs)
	rTrim := strings.TrimSpace(rhs)
	if lTrim == "" && rTrim == "" {
		return
	}
	normSlot := normalizeSlotID(slotID)
	normQ := qno.CanonicalSlotNo(questionNo)
	isTautology := compactMathExpr(lTrim) != "" && compactMathExpr(lTrim) == compactMathExpr(rTrim)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++

	var verMap map[string]bool
	var falsMap map[string]string
	if normSlot != "" {
		qs := s.ensureSlotLocked(normSlot)
		verMap, falsMap = qs.algebraVerified, qs.algebraFalsified
	} else if normQ != "" {
		qs := s.ensureQuestionLocked(normQ)
		verMap, falsMap = qs.algebraVerified, qs.algebraFalsified
	} else {
		verMap, falsMap = s.unscopedAlgVerified, s.unscopedAlgFalsified
	}

	if equivalent {
		if isTautology {
			return
		}
		for _, expr := range []string{lTrim, rTrim} {
			if expr != "" {
				verMap[expr] = true
				delete(falsMap, expr)
			}
		}
		return
	}

	detail := fmt.Sprintf("verify_math 不等价 (%s != %s)", lTrim, rTrim)
	if r := strings.TrimSpace(reason); r != "" {
		detail = fmt.Sprintf("%s: %s", detail, r)
	}
	for _, expr := range []string{lTrim, rTrim} {
		if expr != "" && !verMap[expr] {
			falsMap[expr] = detail
		}
	}
}

// RecordStepChainResult records a /math/step-chain verification outcome for slotID / questionNo.
func (s *MathWitnessSession) RecordStepChainResult(slotID, questionNo string, allValid bool, failedStepExpr string) {
	if s == nil {
		return
	}
	normSlot := normalizeSlotID(slotID)
	normQ := qno.CanonicalSlotNo(questionNo)
	stepExpr := strings.TrimSpace(failedStepExpr)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++

	if normSlot != "" {
		qs := s.ensureSlotLocked(normSlot)
		if allValid {
			qs.stepChainVerified = true
			qs.stepChainFailed = false
			if stepExpr != "" {
				qs.algebraVerified[stepExpr] = true
				delete(qs.algebraFalsified, stepExpr)
			}
		} else {
			qs.stepChainFailed = true
			if stepExpr != "" {
				qs.algebraFalsified[stepExpr] = "verify_step_chain 检测到不等价变形步骤: " + stepExpr
				delete(qs.algebraVerified, stepExpr)
			}
		}
		return
	}
	if normQ != "" {
		qs := s.ensureQuestionLocked(normQ)
		if allValid {
			qs.stepChainVerified = true
			qs.stepChainFailed = false
			if stepExpr != "" {
				qs.algebraVerified[stepExpr] = true
				delete(qs.algebraFalsified, stepExpr)
			}
		} else {
			qs.stepChainFailed = true
			if stepExpr != "" {
				qs.algebraFalsified[stepExpr] = "verify_step_chain 检测到不等价变形步骤: " + stepExpr
				delete(qs.algebraVerified, stepExpr)
			}
		}
		return
	}
	if allValid {
		s.unscopedStepVerified = true
		s.unscopedStepFailed = false
		if stepExpr != "" {
			s.unscopedAlgVerified[stepExpr] = true
			delete(s.unscopedAlgFalsified, stepExpr)
		}
	} else {
		s.unscopedStepFailed = true
		if stepExpr != "" {
			s.unscopedAlgFalsified[stepExpr] = "verify_step_chain 检测到不等价变形步骤: " + stepExpr
			delete(s.unscopedAlgVerified, stepExpr)
		}
	}
}

// FindAlgebraFalsifiedForSlotOrQuestion checks whether targetExpr (or any sub-part) matches
// a falsified expression recorded by verify_math or verify_step_chain for this slot/question.
func (s *MathWitnessSession) FindAlgebraFalsifiedForSlotOrQuestion(
	slotID, questionNo, targetExpr string,
	eq func(a, b string) bool,
) (string, string, bool) {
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
	mergeAlg := func(qs *questionWitnessState) {
		if qs == nil {
			return
		}
		for k, ok := range qs.algebraVerified {
			if ok {
				scopedVerified[k] = true
			}
		}
		for k, v := range qs.algebraFalsified {
			snap[k] = v
		}
	}
	usedSlot := false
	if normSlot != "" {
		if ss := s.bySlot[normSlot]; ss != nil {
			usedSlot = true
			mergeAlg(ss)
			for k, v := range s.unscopedAlgFalsified {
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
			mergeAlg(s.byQuestion[normQ])
			for k, qs := range s.byQuestion {
				if isSubQuestionWitnessKey(k, normQ) {
					mergeAlg(qs)
				}
			}
			for pKey := parentWitnessKey(normQ); pKey != ""; pKey = parentWitnessKey(pKey) {
				mergeAlg(s.byQuestion[pKey])
			}
			for k, v := range s.unscopedAlgFalsified {
				if !scopedVerified[k] {
					if _, exists := snap[k]; !exists {
						snap[k] = v
					}
				}
			}
		} else {
			for k, v := range s.unscopedAlgFalsified {
				snap[k] = v
			}
		}
	}
	s.mu.Unlock()

	if len(snap) == 0 {
		return "", "", false
	}
	for _, seg := range segs {
		for cand, detail := range snap {
			if exprMatchesCandidate(cand, seg, eq) {
				return cand, detail, true
			}
		}
	}
	return "", "", false
}

// IsAlgebraVerifiedForSlotOrQuestion reports whether targetExpr was explicitly verified via
// verify_math / verify_step_chain and is not currently algebra-falsified.
func (s *MathWitnessSession) IsAlgebraVerifiedForSlotOrQuestion(
	slotID, questionNo, targetExpr string,
	eq func(a, b string) bool,
) bool {
	if s == nil {
		return false
	}
	if _, _, hit := s.FindAlgebraFalsifiedForSlotOrQuestion(slotID, questionNo, targetExpr, eq); hit {
		return false
	}
	segs := SplitMathAnswerSegments(targetExpr)
	if len(segs) == 0 {
		return false
	}
	normSlot := normalizeSlotID(slotID)
	normQ := qno.CanonicalSlotNo(questionNo)

	s.mu.Lock()
	verList := make([]string, 0)
	addVer := func(m map[string]bool) {
		for k, ok := range m {
			if ok {
				verList = append(verList, k)
			}
		}
	}
	if normSlot != "" {
		if ss := s.bySlot[normSlot]; ss != nil {
			addVer(ss.algebraVerified)
		} else if normQ != "" {
			if qs := s.byQuestion[normQ]; qs != nil {
				addVer(qs.algebraVerified)
			}
		}
	} else if normQ != "" {
		if qs := s.byQuestion[normQ]; qs != nil {
			addVer(qs.algebraVerified)
		}
		for k, qs := range s.byQuestion {
			if qs != nil && isSubQuestionWitnessKey(k, normQ) {
				addVer(qs.algebraVerified)
			}
		}
	} else {
		addVer(s.unscopedAlgVerified)
	}
	s.mu.Unlock()

	if len(verList) == 0 {
		return false
	}
	for _, seg := range segs {
		matched := false
		for _, cand := range verList {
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

// AnswerSelfConsistencyResult holds the outcome of checking an AI-generated answer against its analysis.
type AnswerSelfConsistencyResult struct {
	Consistent          *bool          `json:"consistent"`
	AnswerExpr          string         `json:"answer_expr,omitempty"`
	ExtractedConclusion string         `json:"extracted_conclusion,omitempty"`
	Reason              string         `json:"reason,omitempty"`
	Counterexample      map[string]any `json:"counterexample,omitempty"`
}

func extractLastMathSpan(text string) string {
	matches := reMathInlineSpan.FindAllStringSubmatch(text, -1)
	for i := len(matches) - 1; i >= 0; i-- {
		for j := 1; j < len(matches[i]); j++ {
			if cand := strings.TrimSpace(matches[i][j]); cand != "" {
				return cand
			}
		}
	}
	return ""
}

func extractAnalysisConclusion(analysisLatex string) string {
	trimmed := strings.TrimSpace(analysisLatex)
	if trimmed == "" {
		return ""
	}
	locs := reConclusionMarker.FindAllStringIndex(trimmed, -1)
	for i := len(locs) - 1; i >= 0; i-- {
		tail := strings.TrimSpace(trimmed[locs[i][1]:])
		if tail == "" {
			continue
		}
		if span := extractLastMathSpan(tail); span != "" {
			return span
		}
		if m := reClauseTrailing.FindStringSubmatch(tail); len(m) == 2 {
			cand := strings.TrimSpace(m[1])
			if cand != "" && !reChoiceOnlyAnswer.MatchString(cand) && reHasMathContent.MatchString(cand) {
				return cand
			}
		}
	}
	return extractLastMathSpan(trimmed)
}

func stripOuterMathDelimiters(raw string) string {
	t := strings.TrimSpace(raw)
	for _, pair := range [][2]string{{"$$", "$$"}, {"$", "$"}, {`\(`, `\)`}, {`\[`, `\]`}} {
		if strings.HasPrefix(t, pair[0]) && strings.HasSuffix(t, pair[1]) && len(t) > len(pair[0])+len(pair[1]) {
			t = strings.TrimSpace(t[len(pair[0]) : len(t)-len(pair[1])])
		}
	}
	return t
}

// VerifyAnswerSelfConsistency deterministically cross-checks an AI-generated answer against
// the final mathematical conclusion derived inside analysisLatex via py-tools /math/verify.
func VerifyAnswerSelfConsistency(
	ctx context.Context,
	py *pytools.Client,
	answerLatex, analysisLatex string,
) (*AnswerSelfConsistencyResult, error) {
	ans := stripOuterMathDelimiters(answerLatex)
	if py == nil || ans == "" || strings.TrimSpace(analysisLatex) == "" {
		return &AnswerSelfConsistencyResult{Consistent: nil, AnswerExpr: ans}, nil
	}
	if reChoiceOnlyAnswer.MatchString(ans) || reProofOnlyText.MatchString(ans) {
		return &AnswerSelfConsistencyResult{Consistent: nil, AnswerExpr: ans}, nil
	}
	conclusion := stripOuterMathDelimiters(extractAnalysisConclusion(analysisLatex))
	if conclusion == "" || reChoiceOnlyAnswer.MatchString(conclusion) {
		return &AnswerSelfConsistencyResult{Consistent: nil, AnswerExpr: ans}, nil
	}
	resp, err := py.VerifyEquivalence(ctx, ans, conclusion)
	if err != nil {
		return nil, err
	}
	out := &AnswerSelfConsistencyResult{
		Consistent:          resp.Equivalent,
		AnswerExpr:          ans,
		ExtractedConclusion: conclusion,
		Reason:              resp.Reason,
		Counterexample:      resp.Counterexample,
	}
	if resp.Equivalent != nil && !*resp.Equivalent && out.Reason == "" {
		out.Reason = fmt.Sprintf("答案 %s 与解析最终结论 %s 不等价", ans, conclusion)
	}
	return out, nil
}
