package pytools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestVerifyEquivalenceStepChainAndSlotIDWitnessClient(t *testing.T) {
	var gotWitnessSlot string
	var gotVerifyReq MathEquivalenceRequest
	var gotStepReq MathStepChainRequest

	mux := http.NewServeMux()
	mux.HandleFunc("/v2/math/verify-witness", func(w http.ResponseWriter, r *http.Request) {
		var req MathWitnessVerifyRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		gotWitnessSlot = req.SlotID
		_ = json.NewEncoder(w).Encode(MathWitnessVerifyResponse{
			OK:                 true,
			SlotID:             req.SlotID,
			QuestionNo:         req.QuestionNo,
			Landlock:           "enforced_zero_fs",
			InvariantsPassed:   true,
			AllQueriesVerified: true,
			Queries:            []MathWitnessQueryResult{{Name: "r", Verified: true, SamplesChecked: 3}},
			MathGateReceipt:    "math-v1.aaaaaaaaaaaaaaaa." + "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		})
	})
	mux.HandleFunc("/math/verify", func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&gotVerifyReq); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		eq := gotVerifyReq.StudentLatex == "10 m/s" && gotVerifyReq.ReferenceLatex == "36 km/h"
		resp := MathEquivalenceResponse{Equivalent: &eq}
		if !eq {
			resp.Reason = "incompatible physical dimensions (L vs T)"
		}
		_ = json.NewEncoder(w).Encode(resp)
	})
	mux.HandleFunc("/math/step-chain", func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&gotStepReq); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		allEq := false
		errIdx := 2
		_ = json.NewEncoder(w).Encode(MathStepChainResponse{
			AllEquivalent:   &allEq,
			FirstErrorIndex: &errIdx,
			Transitions: []MathStepTransition{
				{FromIndex: 0, ToIndex: 1, Equivalent: &allEq, Counterexample: map[string]any{"x": 0.0}},
			},
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	c, err := NewClient(Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer c.Close()

	ctx := context.Background()
	wResp, err := c.VerifyMathWitness(ctx, MathWitnessVerifyRequest{
		SlotID:           "Slot-M2-Q1",
		QuestionNo:       "1",
		ConstructionCode: "def build(t): return {}",
		SampleParams:     []float64{1, 2, 3},
		Invariants:       []string{"True"},
		Queries:          []MathWitnessQuery{{Name: "r", MeasuredExpr: "2", CandidateExpr: "2"}},
	})
	if err != nil || !wResp.HasValidReceipt() || gotWitnessSlot != "Slot-M2-Q1" || wResp.SlotID != "Slot-M2-Q1" {
		t.Fatalf("VerifyMathWitness slot_id roundtrip failed: gotSlot=%q resp=%+v err=%v", gotWitnessSlot, wResp, err)
	}

	eqOK, err := c.VerifyEquivalence(ctx, "10 m/s", "36 km/h")
	if err != nil || eqOK.Equivalent == nil || !*eqOK.Equivalent || gotVerifyReq.Domain != "real" {
		t.Fatalf("VerifyEquivalence true failed: resp=%+v req=%+v err=%v", eqOK, gotVerifyReq, err)
	}

	eqBad, err := c.VerifyEquivalence(ctx, "10 m", "10 s")
	if err != nil || eqBad.Equivalent == nil || *eqBad.Equivalent || eqBad.Reason == "" {
		t.Fatalf("VerifyEquivalence false failed: resp=%+v err=%v", eqBad, err)
	}

	stepResp, err := c.VerifyStepChain(ctx, MathStepChainRequest{Steps: []string{`-2x \le 4`, `x \le -2`}})
	if err != nil || stepResp.AllEquivalent == nil || *stepResp.AllEquivalent || stepResp.FirstErrorIndex == nil || *stepResp.FirstErrorIndex != 2 {
		t.Fatalf("VerifyStepChain failed: resp=%+v err=%v", stepResp, err)
	}
}
