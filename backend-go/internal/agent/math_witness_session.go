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

// normalizeSlotID preserves an immutable slot_id verbatim after NUL removal and outer trim (max 128 runes).
// Unlike qno.CanonicalSlotNo, it NEVER folds case or question-number punctuation.
func normalizeSlotID(raw string) string {
	clean := strings.TrimSpace(strings.ReplaceAll(raw, "\x00", ""))
	if len(clean) <= 128 {
		return clean
	}
	runes := []rune(clean)
	if len(runes) > 128 {
		return string(runes[:128])
	}
	return clean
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
	algebraVerified      map[string]bool
	algebraFalsified     map[string]string
	stepChainFailed      bool
	stepChainVerified    bool
}

func newQuestionWitnessState() *questionWitnessState {
	return &questionWitnessState{
		verified:         make(map[string]bool),
		falsified:        make(map[string]string),
		falsifiedProps:   make(map[string]bool),
		algebraVerified:  make(map[string]bool),
		algebraFalsified: make(map[string]string),
	}
}

// MathWitnessSession records Landlock /v2/math/verify-witness and SymPy /math/* outcomes across a ReAct run
// so Validate hooks can block counterexample-falsified candidates and tag unverified anchors per slot/question.
type MathWitnessSession struct {
	mu                     sync.Mutex
	calls                  int
	validReceipts          []string
	verified               map[string]bool
	falsified              map[string]string
	bySlot                 map[string]*questionWitnessState
	byQuestion             map[string]*questionWitnessState
	expectedQuestionCount  int
	unscopedValidReceipt   bool
	unscopedPropsOK        int
	unscopedPropFalsified  bool
	unscopedFalsifiedProps map[string]bool
	unscopedOpaquePropLock bool
	unscopedProofReceipt   bool
	unscopedAlgVerified    map[string]bool
	unscopedAlgFalsified   map[string]string
	unscopedStepFailed     bool
	unscopedStepVerified   bool
}

func NewMathWitnessSession() *MathWitnessSession {
	return &MathWitnessSession{
		verified:               make(map[string]bool),
		falsified:              make(map[string]string),
		bySlot:                 make(map[string]*questionWitnessState),
		byQuestion:             make(map[string]*questionWitnessState),
		unscopedFalsifiedProps: make(map[string]bool),
		unscopedAlgVerified:    make(map[string]bool),
		unscopedAlgFalsified:   make(map[string]string),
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

func (s *MathWitnessSession) ensureSlotLocked(normSlot string) *questionWitnessState {
	qs, ok := s.bySlot[normSlot]
	if !ok {
		qs = newQuestionWitnessState()
		s.bySlot[normSlot] = qs
	}
	return qs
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
	var allProps *bool
	if resp != nil {
		allProps = resp.AllPropositionsVerified
	}
	s.RecordWithSlotAndDetails(req.SlotID, req.QuestionNo, req, resp, receiptHMACValid, allProps)
}

// RecordWithDetails stores a witness verification outcome isolated by canonical question_no (slot_id == "").
func (s *MathWitnessSession) RecordWithDetails(
	questionNo string,
	req pytools.MathWitnessVerifyRequest,
	resp *pytools.MathWitnessVerifyResponse,
	receiptHMACValid bool,
	allPropsVerified *bool,
) {
	s.RecordWithSlotAndDetails("", questionNo, req, resp, receiptHMACValid, allPropsVerified)
}

// RecordWithSlotAndDetails stores a witness outcome with strict slot_id-first physical isolation.
// When slotID is non-empty, writes go ONLY to s.bySlot[slotID] and never spill into byQuestion or unscoped pools.
// When slotID is empty and questionNo is non-empty, writes go ONLY to s.byQuestion[normQ].
// When both are empty, writes go ONLY to unscoped pools.
func (s *MathWitnessSession) RecordWithSlotAndDetails(
	slotID string,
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

	var qs *questionWitnessState
	if normSlot := normalizeSlotID(slotID); normSlot != "" {
		qs = s.ensureSlotLocked(normSlot)
	} else if normQ := qno.CanonicalSlotNo(questionNo); normQ != "" {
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
	return s.HasValidReceiptForSlotOrQuestion("", questionNo)
}

// HasValidReceiptForSlotOrQuestion checks whether a valid, non-falsified witness receipt exists
// for slotID (strictly isolated when recorded in bySlot) or canonical questionNo fallback.
func (s *MathWitnessSession) HasValidReceiptForSlotOrQuestion(slotID, questionNo string) bool {
	normSlot := normalizeSlotID(slotID)
	normQ := qno.CanonicalSlotNo(questionNo)
	if s == nil || (normSlot == "" && normQ == "") {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.isSlotOrQuestionPropFalsifiedLocked(normSlot, normQ) {
		return false
	}
	if normSlot != "" {
		if ss := s.bySlot[normSlot]; ss != nil {
			return ss.hasValidReceipt
		}
		if normQ == "" {
			return false
		}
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

// parentWitnessKey peels exactly one innermost sub-question level at a time:
// "18(1)(2)" -> "18(1)" -> "18" -> ""; "18.1.2" -> "18.1" -> "18" -> "".
func parentWitnessKey(key string) string {
	lastOpen := strings.LastIndexByte(key, '(')
	lastDot := strings.LastIndexByte(key, '.')
	cut := max(lastOpen, lastDot)
	if cut <= 0 {
		return ""
	}
	return key[:cut]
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
	for pKey := parentWitnessKey(normQ); pKey != ""; pKey = parentWitnessKey(pKey) {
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

func (s *MathWitnessSession) isSlotOrQuestionPropFalsifiedLocked(normSlot, normQ string) bool {
	if normSlot != "" {
		if ss := s.bySlot[normSlot]; ss != nil {
			if ss.propositionFalsified {
				return true
			}
			if s.unscopedPropFalsified {
				return s.expectedQuestionCount == 1 || !ss.hasValidReceipt
			}
			return false
		}
		if normQ == "" {
			return s.unscopedPropFalsified
		}
	}
	return s.isQuestionPropFalsifiedLocked(normQ)
}

func (s *MathWitnessSession) IsQuestionPropositionFalsified(questionNo string) bool {
	return s.IsSlotOrQuestionPropositionFalsified("", questionNo)
}

func (s *MathWitnessSession) IsSlotOrQuestionPropositionFalsified(slotID, questionNo string) bool {
	if s == nil {
		return false
	}
	normSlot := normalizeSlotID(slotID)
	normQ := qno.CanonicalSlotNo(questionNo)
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.isSlotOrQuestionPropFalsifiedLocked(normSlot, normQ)
}
