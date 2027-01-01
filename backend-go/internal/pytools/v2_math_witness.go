package pytools

import (
	"context"
	"fmt"
	"strings"
)

// MathWitnessQuery specifies one target ratio, angle, or algebraic formula to verify numerically.
type MathWitnessQuery struct {
	Name          string            `json:"name"`
	ParamDefs     map[string]string `json:"param_defs,omitempty"`
	MeasuredExpr  string            `json:"measured_expr"`
	CandidateExpr string            `json:"candidate_expr"`
}

// MathWitnessVerifyRequest is the request payload for POST /v2/math/verify-witness.
type MathWitnessVerifyRequest struct {
	QuestionNo       string             `json:"question_no,omitempty"`
	ConstructionCode string             `json:"construction_code"`
	SampleParams     []float64          `json:"sample_params"`
	Invariants       []string           `json:"invariants"`
	Queries          []MathWitnessQuery `json:"queries,omitempty"`
	Propositions     []string           `json:"propositions,omitempty"`
	TenantID         string             `json:"tenant_id,omitempty"`
	JobID            string             `json:"job_id,omitempty"`
	TimeoutSec       float64            `json:"timeout_sec,omitempty"`
}

// MathWitnessQueryResult reports numerical verification or exact counterexample for one query.
type MathWitnessQueryResult struct {
	Name           string         `json:"name"`
	Verified       bool           `json:"verified"`
	SamplesChecked int            `json:"samples_checked"`
	Counterexample map[string]any `json:"counterexample,omitempty"`
}

// MathWitnessPropositionResult reports whether an intermediate geometric lemma holds across samples.
type MathWitnessPropositionResult struct {
	Proposition string   `json:"proposition"`
	Holds       bool     `json:"holds"`
	FalseAt     *float64 `json:"false_at,omitempty"`
}

// MathWitnessVerifyResponse is returned by POST /v2/math/verify-witness.
type MathWitnessVerifyResponse struct {
	OK                      bool                           `json:"ok"`
	QuestionNo              string                         `json:"question_no,omitempty"`
	ErrorType               string                         `json:"error_type,omitempty"`
	Error                   string                         `json:"error,omitempty"`
	Landlock                string                         `json:"landlock,omitempty"`
	InvariantsPassed        bool                           `json:"invariants_passed"`
	InvariantFailures       []map[string]any               `json:"invariant_failures,omitempty"`
	AllQueriesVerified      bool                           `json:"all_queries_verified"`
	AllPropositionsVerified *bool                          `json:"all_propositions_verified,omitempty"`
	VerifiedPropositions    []string                       `json:"verified_propositions,omitempty"`
	FalsifiedPropositions   []string                       `json:"falsified_propositions,omitempty"`
	Queries                 []MathWitnessQueryResult       `json:"queries,omitempty"`
	Propositions            []MathWitnessPropositionResult `json:"propositions,omitempty"`
	SampleCount             int                            `json:"sample_count,omitempty"`
	MathGateReceipt         string                         `json:"math_gate_receipt,omitempty"`
	ElapsedMs               float64                        `json:"elapsed_ms,omitempty"`
}

// MathReceiptVerifyResponse is returned by POST /v2/math/verify-receipt.
type MathReceiptVerifyResponse struct {
	OK     bool           `json:"ok"`
	Valid  bool           `json:"valid"`
	Error  string         `json:"error,omitempty"`
	Claims map[string]any `json:"claims,omitempty"`
}

// HasValidReceipt checks that the Landlock witness passed and issued a well-formed math-v1 receipt.
func (r *MathWitnessVerifyResponse) HasValidReceipt() bool {
	if r == nil || !r.OK || !r.InvariantsPassed || r.Landlock != "enforced_zero_fs" || len(r.FalsifiedPropositions) > 0 {
		return false
	}
	if len(r.Queries) == 0 && len(r.Propositions) == 0 {
		return false
	}
	if len(r.Queries) > 0 && !r.AllQueriesVerified {
		return false
	}
	if len(r.Propositions) > 0 && (r.AllPropositionsVerified == nil || !*r.AllPropositionsVerified) {
		for _, p := range r.Propositions {
			if !p.Holds {
				return false
			}
		}
		if r.AllPropositionsVerified != nil && !*r.AllPropositionsVerified {
			return false
		}
	}
	parts := strings.Split(strings.TrimSpace(r.MathGateReceipt), ".")
	return len(parts) == 3 && parts[0] == "math-v1" && len(parts[1]) >= 16 && len(parts[2]) == 64
}

// VerifyMathWitness executes a restricted 2D geometry / algebraic witness inside the Landlock sandbox.
func (c *Client) VerifyMathWitness(ctx context.Context, req MathWitnessVerifyRequest) (*MathWitnessVerifyResponse, error) {
	if c == nil {
		return nil, fmt.Errorf("py-tools client is nil")
	}
	var out MathWitnessVerifyResponse
	if err := c.PostJSON(ctx, "/v2/math/verify-witness", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// VerifyMathReceipt cryptographically verifies a math-v1 HMAC receipt via the py-tools sidecar.
func (c *Client) VerifyMathReceipt(ctx context.Context, receipt string) (*MathReceiptVerifyResponse, error) {
	if c == nil {
		return nil, fmt.Errorf("py-tools client is nil")
	}
	var out MathReceiptVerifyResponse
	if err := c.PostJSON(ctx, "/v2/math/verify-receipt", map[string]string{"receipt": receipt}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
