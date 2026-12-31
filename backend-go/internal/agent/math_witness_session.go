package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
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
// and tag unverified planar geometry anchors.
type MathWitnessSession struct {
	mu            sync.Mutex
	calls         int
	validReceipts []string
	verified      map[string]bool
	falsified     map[string]string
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
		if qr.Verified {
			s.verified[cand] = true
			delete(s.falsified, cand)
		} else if !s.verified[cand] {
			detail := "样本实测不相等"
			if len(qr.Counterexample) > 0 {
				if raw, err := json.Marshal(qr.Counterexample); err == nil {
					detail = string(raw)
				}
			}
			s.falsified[cand] = detail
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

// FindFalsified checks whether targetExpr matches any candidate_expr that was falsified by a
// valid numerical counterexample and never subsequently verified.
func (s *MathWitnessSession) FindFalsified(targetExpr string, eq func(a, b string) bool) (string, string, bool) {
	if s == nil {
		return "", "", false
	}
	trimmed := strings.TrimSpace(targetExpr)
	if trimmed == "" {
		return "", "", false
	}
	s.mu.Lock()
	snap := make(map[string]string, len(s.falsified))
	for k, v := range s.falsified {
		snap[k] = v
	}
	s.mu.Unlock()

	for cand, detail := range snap {
		normCand := pyExprToMathLike(cand)
		if strings.EqualFold(strings.TrimSpace(cand), trimmed) ||
			(eq != nil && (eq(cand, trimmed) || eq(normCand, trimmed))) {
			return cand, fmt.Sprintf("candidate=%s, counterexample=%s", cand, detail), true
		}
	}
	return "", "", false
}

func pyExprToMathLike(expr string) string {
	s := strings.TrimSpace(expr)
	s = strings.ReplaceAll(s, "**", "^")
	s = strings.ReplaceAll(s, "math.", "")
	return s
}
