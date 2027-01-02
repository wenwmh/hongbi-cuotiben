package agent

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"sync"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

var (
	reSubPartSplitter = regexp.MustCompile(`(?:[；;\n]+|(?:^|\s+)(?:\(\d+\)|（\d+）|[①②③④⑤⑥⑦⑧⑨⑩])(?:\s*[:：.]?\s*))`)
	reLeadingSubLabel = regexp.MustCompile(`^(?:\(\d+\)|（\d+）|[①②③④⑤⑥⑦⑧⑨⑩]|\d+[.)、])\s*[:：]?\s*`)
	reProofOnlyText   = regexp.MustCompile(`^(?:证明)?(?:见解析|见证明|略|如上|证明略|证明过程略|成立)[。.!！]?$`)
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
	falsifiedProps       map[string]bool
	opaquePropLock       bool
	verifiedPropositions int
	propositionFalsified bool
	hasValidReceipt      bool
	hasProofReceipt      bool
}

func newQuestionWitnessState() *questionWitnessState {
	return &questionWitnessState{
		verified:       make(map[string]bool),
		falsified:      make(map[string]string),
		falsifiedProps: make(map[string]bool),
	}
}

// MathWitnessSession records Landlock /v2/math/verify-witness outcomes across a single ReAct run
// so Validate hooks can block counterexample-falsified candidates and tag unverified anchors per question.
type MathWitnessSession struct {
	mu                     sync.Mutex
	calls                  int
	validReceipts          []string
	verified               map[string]bool
	falsified              map[string]string
	byQuestion             map[string]*questionWitnessState
	expectedQuestionCount  int
	unscopedValidReceipt   bool
	unscopedPropsOK        int
	unscopedPropFalsified  bool
	unscopedFalsifiedProps map[string]bool
	unscopedOpaquePropLock bool
	unscopedProofReceipt   bool
}

func NewMathWitnessSession() *MathWitnessSession {
	return &MathWitnessSession{
		verified:               make(map[string]bool),
		falsified:              make(map[string]string),
		byQuestion:             make(map[string]*questionWitnessState),
		unscopedFalsifiedProps: make(map[string]bool),
	}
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

// RecordWithDetails stores a witness verification outcome strictly isolated by canonical question_no.
// Scoped calls (normQ != "") write ONLY to s.byQuestion[normQ] and never spill into unscoped pools.
// Unscoped calls (normQ == "") write ONLY to unscoped pools.
// A falsified proposition lock cannot be cleared by subsequent empty-proposition calls.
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
	var passedProps, failedProps []string
	for _, pr := range resp.Propositions {
		prop := strings.TrimSpace(pr.Proposition)
		if pr.Holds {
			verifiedPropCnt++
			if prop != "" {
				passedProps = append(passedProps, prop)
			}
		} else {
			hasPropFalse = true
			if prop != "" {
				failedProps = append(failedProps, prop)
			}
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
			if qs != nil {
				qs.verified[cand] = true
				delete(qs.falsified, cand)
			} else {
				s.verified[cand] = true
				delete(s.falsified, cand)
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
			} else {
				s.falsified[cand] = detail
				delete(s.verified, cand)
			}
		}
	}
	if qs != nil {
		if hasPropFalse {
			if len(failedProps) > 0 {
				for _, p := range failedProps {
					qs.falsifiedProps[p] = true
				}
			} else {
				qs.opaquePropLock = true
			}
			qs.propositionFalsified = true
		} else if fullPass {
			qs.hasValidReceipt = true
			if verifiedPropCnt > 0 {
				for _, p := range passedProps {
					delete(qs.falsifiedProps, p)
				}
				qs.verifiedPropositions += verifiedPropCnt
				qs.hasProofReceipt = true
			}
			qs.propositionFalsified = qs.opaquePropLock || len(qs.falsifiedProps) > 0
		}
	} else {
		if hasPropFalse {
			if len(failedProps) > 0 {
				for _, p := range failedProps {
					s.unscopedFalsifiedProps[p] = true
				}
			} else {
				s.unscopedOpaquePropLock = true
			}
			s.unscopedPropFalsified = true
		} else if fullPass {
			s.unscopedValidReceipt = true
			if verifiedPropCnt > 0 {
				for _, p := range passedProps {
					delete(s.unscopedFalsifiedProps, p)
				}
				s.unscopedPropsOK += verifiedPropCnt
				s.unscopedProofReceipt = true
			}
			s.unscopedPropFalsified = s.unscopedOpaquePropLock || len(s.unscopedFalsifiedProps) > 0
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
	if s.isQuestionPropFalsifiedLocked(normQ) {
		return false
	}
	if qs := s.byQuestion[normQ]; qs != nil && qs.hasValidReceipt {
		return true
	}
	for k, qs := range s.byQuestion {
		if qs != nil && qs.hasValidReceipt && isSubQuestionWitnessKey(k, normQ) {
			return true
		}
	}
	return false
}

func isSubQuestionWitnessKey(childKey, parentKey string) bool {
	return strings.HasPrefix(childKey, parentKey+"(") || strings.HasPrefix(childKey, parentKey+".")
}

func parentWitnessKey(key string) string {
	if idx := strings.IndexByte(key, '('); idx > 0 {
		return key[:idx]
	}
	if idx := strings.IndexByte(key, '.'); idx > 0 {
		return key[:idx]
	}
	return ""
}

func (s *MathWitnessSession) hasCleanScopedReceiptLocked(normQ string) bool {
	if qs := s.byQuestion[normQ]; qs != nil && qs.hasValidReceipt && !qs.propositionFalsified {
		return true
	}
	for k, qs := range s.byQuestion {
		if qs != nil && qs.hasValidReceipt && !qs.propositionFalsified && isSubQuestionWitnessKey(k, normQ) {
			return true
		}
	}
	return false
}

func (s *MathWitnessSession) isQuestionPropFalsifiedLocked(normQ string) bool {
	if normQ == "" {
		return s.unscopedPropFalsified
	}
	if qs := s.byQuestion[normQ]; qs != nil && qs.propositionFalsified {
		return true
	}
	for k, qs := range s.byQuestion {
		if qs != nil && qs.propositionFalsified && isSubQuestionWitnessKey(k, normQ) {
			return true
		}
	}
	if pKey := parentWitnessKey(normQ); pKey != "" {
		if pqs := s.byQuestion[pKey]; pqs != nil && pqs.propositionFalsified {
			return true
		}
	}
	if s.unscopedPropFalsified {
		if s.expectedQuestionCount == 1 || !s.hasCleanScopedReceiptLocked(normQ) {
			return true
		}
	}
	return false
}

func (s *MathWitnessSession) IsQuestionPropositionFalsified(questionNo string) bool {
	if s == nil {
		return false
	}
	normQ := qno.CanonicalSlotNo(questionNo)
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.isQuestionPropFalsifiedLocked(normQ)
}
