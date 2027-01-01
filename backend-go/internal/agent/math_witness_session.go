package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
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

// MathWitnessSession records Landlock /v2/math/verify-witness outcomes across a single ReAct run
// so Validate hooks can deterministically block counterexample-falsified candidate expressions
// and tag unverified planar geometry anchors on a per-question basis.
type MathWitnessSession struct {
	mu                   sync.Mutex
	calls                int
	validReceipts        []string
	verified             map[string]bool
	falsified            map[string]string
	verifiedPropositions int
}

func NewMathWitnessSession() *MathWitnessSession {
	return &MathWitnessSession{
		verified:  make(map[string]bool),
		falsified: make(map[string]string),
	}
}

func (s *MathWitnessSession) Record(req pytools.MathWitnessVerifyRequest, resp *pytools.MathWitnessVerifyResponse, receiptHMACValid bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	if resp == nil || !resp.OK || !resp.InvariantsPassed {
		return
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
		if qr.Verified && receiptHMACValid {
			s.verified[cand] = true
			delete(s.falsified, cand)
		} else if !qr.Verified && !s.verified[cand] {
			detail := "样本实测不相等"
			if len(qr.Counterexample) > 0 {
				if raw, err := json.Marshal(qr.Counterexample); err == nil {
					detail = string(raw)
				}
			}
			s.falsified[cand] = detail
		}
	}
	if receiptHMACValid {
		for _, pr := range resp.Propositions {
			if pr.Holds {
				s.verifiedPropositions++
			}
		}
	}
	if receiptHMACValid && resp.HasValidReceipt() {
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
	if s == nil {
		return "", "", false
	}
	segs := SplitMathAnswerSegments(targetExpr)
	if len(segs) == 0 {
		return "", "", false
	}
	s.mu.Lock()
	snap := make(map[string]string, len(s.falsified))
	for k, v := range s.falsified {
		snap[k] = v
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
func (s *MathWitnessSession) IsAnswerVerified(targetExpr string, eq func(a, b string) bool) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	hasReceipt := len(s.validReceipts) > 0
	verifiedSnap := make([]string, 0, len(s.verified))
	for k, ok := range s.verified {
		if ok {
			verifiedSnap = append(verifiedSnap, k)
		}
	}
	propCnt := s.verifiedPropositions
	s.mu.Unlock()

	if !hasReceipt {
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
		return hasRelationalProofSeg && propCnt > 0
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
