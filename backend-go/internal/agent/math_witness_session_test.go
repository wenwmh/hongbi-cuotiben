package agent

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func signTestMathReceipt(key []byte, claims map[string]any) string {
	body, _ := json.Marshal(claims)
	mac := hmac.New(sha256.New, key)
	mac.Write(body)
	return "math-v1." + base64.URLEncoding.EncodeToString(body) + "." + hex.EncodeToString(mac.Sum(nil))
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestMathWitnessQuestionScopedPropositionsAndReceipts(t *testing.T) {
	signKey := []byte("wave3-agent-witness-secret")
	t.Setenv("DIAGRAM_RECEIPT_SECRET", string(signKey))

	var lastReqQNo string
	mode := "proof_ok"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var req mathWitnessWireRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		lastReqQNo = req.QuestionNo
		allPropsOK := true
		switch mode {
		case "proof_ok":
			receipt := signTestMathReceipt(signKey, map[string]any{
				"tenant_id":                  req.TenantID,
				"job_id":                     req.JobID,
				"question_no":                req.QuestionNo,
				"policy_version":             "math-gate-v1",
				"landlock":                   "enforced_zero_fs",
				"passed":                     true,
				"verified_queries":           []any{},
				"verified_propositions":      req.Propositions,
				"verified_proposition_count": len(req.Propositions),
				"falsified_propositions":     []string{},
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                        true,
				"landlock":                  "enforced_zero_fs",
				"invariants_passed":         true,
				"all_queries_verified":      false,
				"all_propositions_verified": true,
				"verified_propositions":     req.Propositions,
				"falsified_propositions":    []string{},
				"question_no":               req.QuestionNo,
				"propositions":              []map[string]any{{"proposition": req.Propositions[0], "holds": true}},
				"math_gate_receipt":         receipt,
			})
		case "query_ok_prop_false":
			allPropsOK = false
			// Even if a buggy server emitted a receipt, client claim check MUST reject it!
			badReceipt := signTestMathReceipt(signKey, map[string]any{
				"tenant_id":              req.TenantID,
				"job_id":                 req.JobID,
				"question_no":            req.QuestionNo,
				"policy_version":         "math-gate-v1",
				"landlock":               "enforced_zero_fs",
				"passed":                 true,
				"verified_queries":       []map[string]string{{"name": "q1", "candidate_sha256": sha256Hex("1.0")}},
				"verified_propositions":  []string{},
				"falsified_propositions": req.Propositions,
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                        true,
				"landlock":                  "enforced_zero_fs",
				"invariants_passed":         true,
				"all_queries_verified":      true,
				"all_propositions_verified": allPropsOK,
				"verified_propositions":     []string{},
				"falsified_propositions":    req.Propositions,
				"question_no":               req.QuestionNo,
				"queries":                   []map[string]any{{"name": "q1", "verified": true, "samples_checked": 3}},
				"propositions":              []map[string]any{{"proposition": req.Propositions[0], "holds": false}},
				"math_gate_receipt":         badReceipt,
			})
		case "wrong_qno_receipt":
			receipt := signTestMathReceipt(signKey, map[string]any{
				"tenant_id":              req.TenantID,
				"job_id":                 req.JobID,
				"question_no":            "18",
				"policy_version":         "math-gate-v1",
				"landlock":               "enforced_zero_fs",
				"passed":                 true,
				"verified_queries":       []any{},
				"verified_propositions":  req.Propositions,
				"falsified_propositions": []string{},
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                        true,
				"landlock":                  "enforced_zero_fs",
				"invariants_passed":         true,
				"all_queries_verified":      false,
				"all_propositions_verified": true,
				"verified_propositions":     req.Propositions,
				"question_no":               req.QuestionNo,
				"propositions":              []map[string]any{{"proposition": req.Propositions[0], "holds": true}},
				"math_gate_receipt":         receipt,
			})
		case "missing_props_in_claims":
			receipt := signTestMathReceipt(signKey, map[string]any{
				"tenant_id":              req.TenantID,
				"job_id":                 req.JobID,
				"question_no":            req.QuestionNo,
				"policy_version":         "math-gate-v1",
				"landlock":               "enforced_zero_fs",
				"passed":                 true,
				"verified_queries":       []any{},
				"falsified_propositions": []string{},
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                        true,
				"landlock":                  "enforced_zero_fs",
				"invariants_passed":         true,
				"all_queries_verified":      false,
				"all_propositions_verified": true,
				"verified_propositions":     req.Propositions,
				"question_no":               req.QuestionNo,
				"propositions":              []map[string]any{{"proposition": req.Propositions[0], "holds": true}},
				"math_gate_receipt":         receipt,
			})
		}
	}))
	defer srv.Close()

	py, err := pytools.NewClient(pytools.Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer py.Close()

	defs, execTool := BuildPyToolsSet(PyToolsBridgeConfig{PyTools: py, TenantID: "t1", JobID: "j1"})
	foundQNo := false
	for _, d := range defs {
		if d.Name == "verify_geometry_numeric" {
			props, _ := d.Parameters["properties"].(map[string]any)
			_, foundQNo = props["question_no"]
		}
	}
	if !foundQNo {
		t.Fatal("verify_geometry_numeric schema missing question_no field")
	}

	sess := NewMathWitnessSession()
	ctx := WithMathWitnessSession(context.Background(), sess)

	// 1. Valid proof-only receipt for Q23(1) passes for Q23(1), NEVER washes Q24 or unscoped multi-question proof.
	out, err := execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"question_no":"第 23（1）题",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"propositions":["check_similar_tri(A,G,D,C,E,D)"]
	}`))
	if err != nil {
		t.Fatalf("exec proof_ok: %v", err)
	}
	if lastReqQNo != "23(1)" {
		t.Fatalf("expected normalized question_no 23(1) sent to py-tools, got %q", lastReqQNo)
	}
	if !strings.Contains(out.Summary, "签发回执") {
		t.Fatalf("expected receipt summary, got %q", out.Summary)
	}
	if !sess.IsAnswerVerifiedForQuestion("23(1)", "证明：\\triangle AGD \\sim \\triangle CED", nil) {
		t.Fatal("Q23(1) proof-only answer must be verified by its own valid receipt")
	}
	if sess.IsAnswerVerifiedForQuestion("24", "证明略", nil) {
		t.Fatal("Q23(1) proposition receipt MUST NOT wash Q24 pure proof")
	}
	if sess.IsAnswerVerified("证明略", nil) {
		t.Fatal("scoped Q23(1) proposition receipt MUST NOT wash unscoped pure proof")
	}

	// 2. Falsified proposition on Q23(1) locks Q23(1) until a fresh valid receipt clears it.
	mode = "query_ok_prop_false"
	outFalse, err := execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"question_no":"23(1)",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"queries":[{"name":"q1","measured_expr":"1","candidate_expr":"1.0"}],
		"propositions":["check_perp(A,B,C,D)"]
	}`))
	if err != nil {
		t.Fatalf("exec query_ok_prop_false: %v", err)
	}
	if !strings.Contains(outFalse.Summary, "数值反例") {
		t.Fatalf("expected counterexample summary for falsified proposition, got %q", outFalse.Summary)
	}
	if !sess.IsQuestionPropositionFalsified("23(1)") {
		t.Fatal("Q23(1) must be marked proposition-falsified")
	}
	if sess.IsAnswerVerifiedForQuestion("23(1)", "证明：\\triangle AGD \\sim \\triangle CED", nil) {
		t.Fatal("Q23(1) MUST return false after proposition falsification")
	}

	// 3. Replayed receipt with wrong question_no MUST be rejected and NOT clear Q23(1) lock.
	mode = "wrong_qno_receipt"
	_, err = execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"question_no":"23(1)",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"propositions":["check_similar_tri(A,G,D,C,E,D)"]
	}`))
	if err != nil || !sess.IsQuestionPropositionFalsified("23(1)") {
		t.Fatalf("wrong question_no receipt must be rejected; err=%v", err)
	}

	// 4. Receipt missing verified_propositions in claims MUST be rejected.
	mode = "missing_props_in_claims"
	_, err = execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"question_no":"23(1)",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"propositions":["check_similar_tri(A,G,D,C,E,D)"]
	}`))
	if err != nil || !sess.IsQuestionPropositionFalsified("23(1)") {
		t.Fatalf("receipt omitting verified_propositions must be rejected; err=%v", err)
	}

	// 5. Fresh fully-passing receipt for Q23(1) clears the falsified lock.
	mode = "proof_ok"
	_, err = execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"question_no":"23(1)",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"propositions":["check_similar_tri(A,G,D,C,E,D)"]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if sess.IsQuestionPropositionFalsified("23(1)") || !sess.IsAnswerVerifiedForQuestion("23(1)", "证明略", nil) {
		t.Fatal("fresh valid receipt for Q23(1) must clear falsified lock")
	}

	// 6. Unscoped proof-only receipt works ONLY when SetWindowQuestionCount(1).
	unscoped := NewMathWitnessSession()
	uCtx := WithMathWitnessSession(context.Background(), unscoped)
	_, err = execTool(uCtx, "verify_geometry_numeric", json.RawMessage(`{
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"propositions":["check_eq(dist(A,B), dist(C,D))"]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if unscoped.IsAnswerVerified("证明略", nil) {
		t.Fatal("unset window question count must fail-closed for unscoped pure proof")
	}
	unscoped.SetWindowQuestionCount(2)
	if unscoped.IsAnswerVerified("证明略", nil) {
		t.Fatal("multi-question window must reject unscoped pure proof")
	}
	unscoped.SetWindowQuestionCount(1)
	if !unscoped.IsAnswerVerified("证明略", nil) {
		t.Fatal("single-question window with valid unscoped proof receipt must pass")
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestMathWitnessSessionBlocksFalsifiedPropEvenIfHMACFlagTrue(t *testing.T) {
	sess := NewMathWitnessSession()
	falseBool := false
	req := pytools.MathWitnessVerifyRequest{
		Queries:      []pytools.MathWitnessQuery{{Name: "q1", CandidateExpr: "1.0"}},
		Propositions: []string{"check_perp(A,B,C,D)"},
	}
	resp := &pytools.MathWitnessVerifyResponse{
		OK:                 true,
		Landlock:           "enforced_zero_fs",
		InvariantsPassed:   true,
		AllQueriesVerified: true,
		Queries:            []pytools.MathWitnessQueryResult{{Name: "q1", Verified: true}},
		Propositions:       []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: false}},
		MathGateReceipt:    "math-v1.aaaaaaaaaaaaaaaa." + strings.Repeat("a", 64),
	}
	sess.RecordWithDetails("18", req, resp, true, &falseBool)
	if sess.HasValidReceipt() || sess.IsAnswerVerifiedForQuestion("18", "1.0", nil) || !sess.IsQuestionPropositionFalsified("18") {
		t.Fatal("session must reject receipt and lock question whenever any proposition is falsified")
	}
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}
