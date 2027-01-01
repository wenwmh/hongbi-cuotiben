package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var (
	reSubPartSplitter = regexp.MustCompile(`(?:[；;\n]+|(?:^|\s+)(?:\(\d+\)|（\d+）|[①②③④⑤⑥⑦⑧⑨⑩])(?:\s*[:：.]?\s*))`)
	reLeadingSubLabel = regexp.MustCompile(`^(?:\(\d+\)|（\d+）|[①②③④⑤⑥⑦⑧⑨⑩]|\d+[.)、])\s*[:：]?\s*`)
	reProofOnlyText   = regexp.MustCompile(`^(?:证明)?(?:见解析|略|如上|证明略|证明过程略|成立)[。.!！]?$`)
)

type mathWitnessCtxKey struct{}

// WithMathWitnessSession attaches a structured MathWitnessSession to ctx for deterministic witness gating.
func WithMathWitnessSession(ctx context.Context, s *MathWitnessSession) context.Context {
	if s == nil {
		return ctx
	}
	return context.WithValue(ctx, mathWitnessCtxKey{}, s)
}

// MathWitnessSessionFromContext retrieves the active MathWitnessSession from ctx, if any.
func MathWitnessSessionFromContext(ctx context.Context) *MathWitnessSession {
	if ctx == nil {
		return nil
	}
	s, _ := ctx.Value(mathWitnessCtxKey{}).(*MathWitnessSession)
	return s
}

type questionWitnessState struct {
	verified             map[string]bool
	falsified            map[string]string
	verifiedPropositions int
	propositionFalsified bool
	hasValidReceipt      bool
	hasProofReceipt      bool
}

func newQuestionWitnessState() *questionWitnessState {
	return &questionWitnessState{verified: make(map[string]bool), falsified: make(map[string]string)}
}

// MathWitnessSession records Landlock /v2/math/verify-witness outcomes across a single ReAct run
// so Validate hooks can block counterexample-falsified candidates and tag unverified anchors per question.
type MathWitnessSession struct {
	mu                    sync.Mutex
	calls                 int
	validReceipts         []string
	verified              map[string]bool
	falsified             map[string]string
	byQuestion            map[string]*questionWitnessState
	expectedQuestionCount int
	unscopedPropsOK       int
	unscopedPropFalsified bool
	unscopedProofReceipt  bool
}

func NewMathWitnessSession() *MathWitnessSession {
	return &MathWitnessSession{verified: make(map[string]bool), falsified: make(map[string]string), byQuestion: make(map[string]*questionWitnessState)}
}

// SetWindowQuestionCount sets the page window question count; unscoped proofs require count == 1.
func (s *MathWitnessSession) SetWindowQuestionCount(n int) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.expectedQuestionCount = n
	s.mu.Unlock()
}

func (s *MathWitnessSession) ensureQuestionLocked(normQ string) *questionWitnessState {
	qs, ok := s.byQuestion[normQ]
	if !ok {
		qs = newQuestionWitnessState()
		s.byQuestion[normQ] = qs
	}
	return qs
}

func hasMathReceiptFormat(receipt string) bool {
	parts := strings.Split(strings.TrimSpace(receipt), ".")
	return len(parts) == 3 && parts[0] == "math-v1" && len(parts[1]) >= 16 && len(parts[2]) == 64
}

func (s *MathWitnessSession) Record(req pytools.MathWitnessVerifyRequest, resp *pytools.MathWitnessVerifyResponse, receiptHMACValid bool) {
	s.RecordWithDetails("", req, resp, receiptHMACValid, nil)
}

// RecordWithDetails stores a witness verification outcome isolated by canonical question_no.
// Passing an empty questionNo records an unscoped call that never washes multi-question proofs.
func (s *MathWitnessSession) RecordWithDetails(
	questionNo string,
	req pytools.MathWitnessVerifyRequest,
	resp *pytools.MathWitnessVerifyResponse,
	receiptHMACValid bool,
	allPropsVerified *bool,
) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	if resp == nil || !resp.OK || !resp.InvariantsPassed {
		return
	}
	verifiedPropCnt := 0
	hasPropFalse := false
	for _, pr := range resp.Propositions {
		if pr.Holds {
			verifiedPropCnt++
		} else {
			hasPropFalse = true
		}
	}
	if (len(req.Propositions) > 0 || len(resp.Propositions) > 0) && allPropsVerified != nil && !*allPropsVerified {
		hasPropFalse = true
	}
	allPropsOK := !hasPropFalse
	hasChecks := len(req.Queries)+len(req.Propositions) > 0
	queriesOK := len(req.Queries) == 0 || resp.AllQueriesVerified
	fullPass := receiptHMACValid && hasMathReceiptFormat(resp.MathGateReceipt) &&
		resp.Landlock == "enforced_zero_fs" && hasChecks && queriesOK && allPropsOK

	normQ := qno.CanonicalSlotNo(questionNo)
	var qs *questionWitnessState
	if normQ != "" {
		qs = s.ensureQuestionLocked(normQ)
	}
	candByName := make(map[string]string, len(req.Queries))
	for _, q := range req.Queries {
		candByName[q.Name] = strings.TrimSpace(q.CandidateExpr)
	}
	for idx, qr := range resp.Queries {
		cand := candByName[qr.Name]
		if cand == "" && idx < len(req.Queries) {
			cand = strings.TrimSpace(req.Queries[idx].CandidateExpr)
		}
		if cand == "" {
			continue
		}
		if qr.Verified && fullPass {
			s.verified[cand] = true
			delete(s.falsified, cand)
			if qs != nil {
				qs.verified[cand] = true
				delete(qs.falsified, cand)
			}
		} else if !qr.Verified {
			detail := "样本实测不相等"
			if len(qr.Counterexample) > 0 {
				if raw, err := json.Marshal(qr.Counterexample); err == nil {
					detail = string(raw)
				}
			}
			if qs != nil {
				qs.falsified[cand] = detail
				delete(qs.verified, cand)
			}
			if !s.verified[cand] || qs != nil {
				s.falsified[cand] = detail
			}
		}
	}
	if qs != nil {
		if hasPropFalse {
			qs.propositionFalsified = true
		} else if fullPass {
			qs.propositionFalsified = false
			qs.hasValidReceipt = true
			if verifiedPropCnt > 0 {
				qs.verifiedPropositions += verifiedPropCnt
				qs.hasProofReceipt = true
			}
		}
	} else {
		if hasPropFalse {
			s.unscopedPropFalsified = true
		} else if fullPass {
			s.unscopedPropFalsified = false
			if verifiedPropCnt > 0 {
				s.unscopedPropsOK += verifiedPropCnt
				s.unscopedProofReceipt = true
			}
		}
	}
	if fullPass {
		s.validReceipts = append(s.validReceipts, resp.MathGateReceipt)
	}
}

func (s *MathWitnessSession) CallCount() int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

func (s *MathWitnessSession) HasValidReceipt() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.validReceipts) > 0
}

func (s *MathWitnessSession) HasValidReceiptForQuestion(questionNo string) bool {
	normQ := qno.CanonicalSlotNo(questionNo)
	if s == nil || normQ == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	qs := s.byQuestion[normQ]
	return qs != nil && qs.hasValidReceipt && !qs.propositionFalsified
}

func (s *MathWitnessSession) IsQuestionPropositionFalsified(questionNo string) bool {
	normQ := qno.CanonicalSlotNo(questionNo)
	if s == nil || normQ == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	qs := s.byQuestion[normQ]
	return qs != nil && qs.propositionFalsified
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
	if strings.EqualFold(strings.TrimSpace(cand), target) || strings.EqualFold(normCand, target) {
		return true
	}
	return eq != nil && (eq(cand, target) || eq(normCand, target))
}

// FindFalsified checks whether targetExpr (or any sub-part conclusion inside a composite answer)
// matches any candidate_expr that was falsified by a valid numerical counterexample and never verified.
func (s *MathWitnessSession) FindFalsified(targetExpr string, eq func(a, b string) bool) (string, string, bool) {
	return s.FindFalsifiedForQuestion("", targetExpr, eq)
}

// FindFalsifiedForQuestion checks candidate falsification scoped to questionNo when provided.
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
	srcMap := s.falsified
	if normQ != "" {
		srcMap = nil
		if qs := s.byQuestion[normQ]; qs != nil {
			srcMap = qs.falsified
		}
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

// IsAnswerVerified checks per-question expression binding: returns true ONLY when the session holds
// a valid cryptographic receipt AND every verifiable numeric/algebraic sub-conclusion of targetExpr
// matches a verified candidate_expr in this session (preventing Q18's receipt from washing Q24).
// Pure proof conclusions require a question-scoped receipt via IsAnswerVerifiedForQuestion or an
// explicit single-question window (SetWindowQuestionCount(1)).
func (s *MathWitnessSession) IsAnswerVerified(targetExpr string, eq func(a, b string) bool) bool {
	return s.IsAnswerVerifiedForQuestion("", targetExpr, eq)
}

// IsAnswerVerifiedForQuestion enforces strict per-question isolation for both verified propositions
// and falsified proposition locks.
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
		qs := s.byQuestion[normQ]
		if qs != nil {
			hasReceipt = qs.hasValidReceipt
			propFalsif = qs.propositionFalsified
			verifiedSnap = make([]string, 0, len(qs.verified))
			for k, ok := range qs.verified {
				if ok {
					verifiedSnap = append(verifiedSnap, k)
				}
			}
			proofOK = qs.hasProofReceipt && qs.verifiedPropositions > 0
		}
	} else {
		hasReceipt = len(s.validReceipts) > 0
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
