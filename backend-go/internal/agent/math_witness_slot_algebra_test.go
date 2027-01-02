package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestMathWitnessSlotIDPhysicalIsolationForDuplicateQuestionOnes(t *testing.T) {
	signKey := []byte("wave1-f2-slot-secret")
	t.Setenv("DIAGRAM_RECEIPT_SECRET", string(signKey))

	mode := "exact"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var req mathWitnessWireRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		claimSlot := req.SlotID
		if mode == "replay_m1_slot" {
			claimSlot = "Slot-M1-Q1"
		}
		if mode == "falsify_query" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                   true,
				"slot_id":              req.SlotID,
				"question_no":          req.QuestionNo,
				"landlock":             "enforced_zero_fs",
				"invariants_passed":    true,
				"all_queries_verified": false,
				"queries":              []map[string]any{{"name": "q1", "verified": false, "counterexample": map[string]any{"t": 35}}},
			})
			return
		}
		receipt := signTestMathReceipt(signKey, map[string]any{
			"tenant_id":              req.TenantID,
			"job_id":                 req.JobID,
			"slot_id":                claimSlot,
			"question_no":            req.QuestionNo,
			"policy_version":         "math-gate-v1",
			"landlock":               "enforced_zero_fs",
			"passed":                 true,
			"verified_queries":       []map[string]string{{"name": "q1", "candidate_sha256": sha256Hex("2")}},
			"verified_propositions":  []string{},
			"falsified_propositions": []string{},
		})
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":                        true,
			"slot_id":                   req.SlotID,
			"question_no":               req.QuestionNo,
			"landlock":                  "enforced_zero_fs",
			"invariants_passed":         true,
			"all_queries_verified":      true,
			"all_propositions_verified": true,
			"queries":                   []map[string]any{{"name": "q1", "verified": true, "samples_checked": 3}},
			"math_gate_receipt":         receipt,
		})
	}))
	defer srv.Close()

	py, err := pytools.NewClient(pytools.Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer py.Close()

	defs, execTool := BuildPyToolsSet(PyToolsBridgeConfig{PyTools: py, TenantID: "t1", JobID: "j1"})
	for _, toolName := range []string{"verify_geometry_numeric", "verify_math", "verify_step_chain"} {
		foundSlot := false
		foundQNo := false
		for _, d := range defs {
			if d.Name == toolName {
				props, _ := d.Parameters["properties"].(map[string]any)
				_, foundSlot = props["slot_id"]
				_, foundQNo = props["question_no"]
			}
		}
		if !foundSlot || !foundQNo {
			t.Fatalf("tool %s schema must expose both slot_id and question_no (slot=%v qno=%v)", toolName, foundSlot, foundQNo)
		}
	}

	sess := NewMathWitnessSession()
	ctx := WithMathWitnessSession(context.Background(), sess)

	// 1. Module 1 Q1 (slot_id="Slot-M1-Q1", question_no="1") verifies answer "2".
	out, err := execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"slot_id":"  Slot-M1-Q1  ",
		"question_no":"1",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"queries":[{"name":"q1","measured_expr":"2","candidate_expr":"2"}]
	}`))
	if err != nil || !strings.Contains(out.Summary, "签发回执") {
		t.Fatalf("Module 1 Q1 receipt failed: summary=%q err=%v", out.Summary, err)
	}
	if !sess.HasValidReceiptForSlotOrQuestion("Slot-M1-Q1", "1") || !sess.IsAnswerVerifiedForSlotOrQuestion("Slot-M1-Q1", "1", "2", nil) {
		t.Fatal("Slot-M1-Q1 must be verified for answer 2")
	}
	// Module 2 Q1 shares question_no="1" in the same window — MUST remain completely isolated!
	if sess.HasValidReceiptForSlotOrQuestion("Slot-M2-Q1", "1") || sess.IsAnswerVerifiedForSlotOrQuestion("Slot-M2-Q1", "1", "2", nil) {
		t.Fatal("Slot-M1-Q1 receipt bled into same-window duplicate question_no=1 Slot-M2-Q1!")
	}
	// Case-sensitive slot_id check: "slot-m1-q1" != "Slot-M1-Q1" (no folding!)
	if sess.HasValidReceiptForSlotOrQuestion("slot-m1-q1", "1") {
		t.Fatal("slot_id must NOT be case-folded")
	}

	// 2. Replaying Slot-M1-Q1 HMAC receipt for Slot-M2-Q1 MUST be rejected!
	mode = "replay_m1_slot"
	_, err = execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"slot_id":"Slot-M2-Q1",
		"question_no":"1",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"queries":[{"name":"q1","measured_expr":"2","candidate_expr":"2"}]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if sess.HasValidReceiptForSlotOrQuestion("Slot-M2-Q1", "1") || sess.IsAnswerVerifiedForSlotOrQuestion("Slot-M2-Q1", "1", "2", nil) {
		t.Fatal("replayed receipt bound to Slot-M1-Q1 MUST be rejected for Slot-M2-Q1")
	}

	// 3. Falsifying Slot-M2-Q1 (question_no="1") MUST block Slot-M2-Q1 without contaminating Slot-M1-Q1!
	mode = "falsify_query"
	_, err = execTool(ctx, "verify_geometry_numeric", json.RawMessage(`{
		"slot_id":"Slot-M2-Q1",
		"question_no":"1",
		"construction_code":"def build(t): return {}",
		"sample_params":[1,2,3],
		"invariants":["True"],
		"queries":[{"name":"q1","measured_expr":"2","candidate_expr":"2"}]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, hit := sess.FindFalsifiedForSlotOrQuestion("Slot-M2-Q1", "1", "2", nil); !hit {
		t.Fatal("Slot-M2-Q1 must record falsification for 2")
	}
	if _, _, hit := sess.FindFalsifiedForSlotOrQuestion("Slot-M1-Q1", "1", "2", nil); hit {
		t.Fatal("Slot-M2-Q1 falsification MUST NOT bleed into Slot-M1-Q1")
	}
	if !sess.IsAnswerVerifiedForSlotOrQuestion("Slot-M1-Q1", "1", "2", nil) {
		t.Fatal("Slot-M1-Q1 must remain verified after Slot-M2-Q1 falsification")
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestParentWitnessKeyAndThreeLevelNestedSubQuestions(t *testing.T) {
	cases := [][2]string{
		{"18(1)(2)", "18(1)"},
		{"18(1)", "18"},
		{"18", ""},
		{"18.1.2", "18.1"},
		{"18.1", "18"},
		{"18(1).2", "18(1)"},
		{"18.1(2)", "18.1"},
		{"m2-18(1)(2)", "m2-18(1)"},
	}
	for _, tc := range cases {
		if got := parentWitnessKey(tc[0]); got != tc[1] {
			t.Fatalf("parentWitnessKey(%q) = %q, want %q", tc[0], got, tc[1])
		}
	}

	falseBool := false
	// Falsify middle node 18(1): MUST block 18(1)(2) and root 18, NEVER bleed into sibling 18(2) or 18(2)(1)!
	midSess := NewMathWitnessSession()
	midSess.RecordWithDetails("18(1)",
		pytools.MathWitnessVerifyRequest{
			Queries:      []pytools.MathWitnessQuery{{Name: "q", CandidateExpr: "5"}},
			Propositions: []string{"check_perp(A,B,C,D)"},
		},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: false,
			Queries:      []pytools.MathWitnessQueryResult{{Name: "q", Verified: false, Counterexample: map[string]any{"t": 40}}},
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: false}},
		}, false, &falseBool,
	)
	if !midSess.IsQuestionPropositionFalsified("18(1)(2)") {
		t.Fatal("18(1) proposition falsification MUST propagate down to 3rd-level child 18(1)(2)")
	}
	if _, _, hit := midSess.FindFalsifiedForQuestion("18(1)(2)", "5", nil); !hit {
		t.Fatal("18(1) numeric falsification MUST propagate down to 3rd-level child 18(1)(2)")
	}
	if !midSess.IsQuestionPropositionFalsified("18") {
		t.Fatal("18(1) falsification MUST propagate up to root 18")
	}
	if midSess.IsQuestionPropositionFalsified("18(2)") || midSess.IsQuestionPropositionFalsified("18(2)(1)") {
		t.Fatal("18(1) falsification MUST NOT bleed into sibling branch 18(2) / 18(2)(1)")
	}

	// Falsify leaf 18(1)(2): MUST block 18(1) and 18, NEVER bleed into sibling 18(1)(1)!
	leafSess := NewMathWitnessSession()
	leafSess.RecordWithDetails("18(1)(2)",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_parallel(A,B,C,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_parallel(A,B,C,D)", Holds: false}},
		}, false, &falseBool,
	)
	if !leafSess.IsQuestionPropositionFalsified("18(1)") || !leafSess.IsQuestionPropositionFalsified("18") {
		t.Fatal("3rd-level leaf 18(1)(2) falsification MUST propagate to both 18(1) and 18")
	}
	if leafSess.IsQuestionPropositionFalsified("18(1)(1)") || leafSess.IsQuestionPropositionFalsified("18(2)") {
		t.Fatal("3rd-level leaf 18(1)(2) falsification MUST NOT bleed into sibling 18(1)(1) or 18(2)")
	}

	// Falsify root 18: MUST propagate all the way down to 3rd-level 18(1)(2)!
	rootSess := NewMathWitnessSession()
	rootSess.RecordWithDetails("18",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_eq(1, 2)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_eq(1, 2)", Holds: false}},
		}, false, &falseBool,
	)
	if !rootSess.IsQuestionPropositionFalsified("18(1)(2)") {
		t.Fatal("root 18 falsification MUST walk multi-level ancestors down to 18(1)(2)")
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestVerifyMathAndStepChainFalsificationLockAndSelfConsistency(t *testing.T) {
	var sawExtraVerifyFields bool
	var sawExtraStepFields bool

	mux := http.NewServeMux()
	mux.HandleFunc("/math/verify", func(w http.ResponseWriter, r *http.Request) {
		var raw map[string]any
		_ = json.NewDecoder(r.Body).Decode(&raw)
		for k := range raw {
			if k != "student_latex" && k != "reference_latex" && k != "domain" && k != "variables" {
				sawExtraVerifyFields = true
			}
		}
		lhs, _ := raw["student_latex"].(string)
		rhs, _ := raw["reference_latex"].(string)
		eq := (lhs == rhs) || (lhs == "2*x + 4 = 6" && rhs == "x = 1") || (lhs == "x = 1" && rhs == "x = 1") ||
			(lhs == "10 m/s" && rhs == "36 km/h")
		resp := map[string]any{"equivalent": eq}
		if !eq {
			resp["counterexample"] = map[string]any{"x": 1.0}
		}
		_ = json.NewEncoder(w).Encode(resp)
	})
	mux.HandleFunc("/math/step-chain", func(w http.ResponseWriter, r *http.Request) {
		var raw map[string]any
		_ = json.NewDecoder(r.Body).Decode(&raw)
		for k := range raw {
			if k != "steps" && k != "domain" && k != "variables" {
				sawExtraStepFields = true
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"all_equivalent":    false,
			"first_error_index": 2,
			"transitions": []map[string]any{
				{"from_index": 0, "to_index": 1, "equivalent": false, "counterexample": map[string]any{"x": 4.0}},
			},
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	py, err := pytools.NewClient(pytools.Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer py.Close()

	_, execTool := BuildPyToolsSet(PyToolsBridgeConfig{PyTools: py})
	sess := NewMathWitnessSession()
	ctx := WithMathWitnessSession(context.Background(), sess)

	// 1. verify_math returns equivalent=false for slot-a (question_no="1") -> blocks "x = 2" in slot-a ONLY.
	outBad, err := execTool(ctx, "verify_math", json.RawMessage(`{
		"slot_id":"slot-a",
		"question_no":"1",
		"student_latex":"x = 2",
		"reference_latex":"x = 1"
	}`))
	if err != nil || !strings.Contains(outBad.Summary, "不等价") {
		t.Fatalf("verify_math false call failed: summary=%q err=%v", outBad.Summary, err)
	}
	if sawExtraVerifyFields {
		t.Fatal("verify_math leaked slot_id/question_no to py-tools /math/verify payload")
	}
	if _, _, hit := sess.FindAlgebraFalsifiedForSlotOrQuestion("slot-a", "1", "x = 2", nil); !hit {
		t.Fatal("FindAlgebraFalsifiedForSlotOrQuestion must catch falsified x = 2 in slot-a")
	}
	if _, _, hit := sess.FindFalsifiedForSlotOrQuestion("slot-a", "1", "x = 2", nil); !hit {
		t.Fatal("FindFalsifiedForSlotOrQuestion must also catch verify_math falsification in slot-a")
	}
	if _, _, hit := sess.FindFalsifiedForSlotOrQuestion("slot-b", "1", "x = 2", nil); hit {
		t.Fatal("slot-a verify_math falsification MUST NOT bleed into duplicate question_no=1 slot-b")
	}

	// 2. Trivial self-tautology verify_math("x = 2", "x = 2") -> true MUST NOT wash falsification!
	_, err = execTool(ctx, "verify_math", json.RawMessage(`{
		"slot_id":"slot-a",
		"question_no":"1",
		"student_latex":"x = 2",
		"reference_latex":"x = 2"
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, hit := sess.FindAlgebraFalsifiedForSlotOrQuestion("slot-a", "1", "x = 2", nil); !hit {
		t.Fatal("trivial tautology x = 2 == x = 2 washed falsified lock!")
	}

	// 3. Non-trivial verify_math("2*x + 4 = 6", "x = 1") -> true verifies "x = 1" and removes it from falsified,
	//    while leaving "x = 2" falsified!
	outOK, err := execTool(ctx, "verify_math", json.RawMessage(`{
		"slot_id":"slot-a",
		"question_no":"1",
		"student_latex":"2*x + 4 = 6",
		"reference_latex":"x = 1"
	}`))
	if err != nil || !strings.Contains(outOK.Summary, "确认等价") {
		t.Fatalf("verify_math true call failed: summary=%q err=%v", outOK.Summary, err)
	}
	if !sess.IsAlgebraVerifiedForSlotOrQuestion("slot-a", "1", "x = 1", nil) {
		t.Fatal("x = 1 must be algebra-verified after non-trivial equivalence")
	}
	if _, _, hit := sess.FindAlgebraFalsifiedForSlotOrQuestion("slot-a", "1", "x = 1", nil); hit {
		t.Fatal("verified x = 1 should no longer be algebra-falsified")
	}
	if _, _, hit := sess.FindAlgebraFalsifiedForSlotOrQuestion("slot-a", "1", "x = 2", nil); !hit {
		t.Fatal("x = 2 must remain algebra-falsified")
	}

	// 4. verify_step_chain returning all_equivalent=false records failing step into slot-c without leaking extra fields.
	outStep, err := execTool(ctx, "verify_step_chain", json.RawMessage(`{
		"slot_id":"slot-c",
		"question_no":"12",
		"steps":["2x - 3 = 5", "2x = 2", "x = 1"]
	}`))
	if err != nil || !strings.Contains(outStep.Summary, "错误变形") {
		t.Fatalf("verify_step_chain failed: summary=%q err=%v", outStep.Summary, err)
	}
	if sawExtraStepFields {
		t.Fatal("verify_step_chain leaked slot_id/question_no to py-tools /math/step-chain payload")
	}
	if _, _, hit := sess.FindFalsifiedForSlotOrQuestion("slot-c", "12", "2x = 2", nil); !hit {
		t.Fatal("verify_step_chain failing step 2x = 2 must be surfaced by FindFalsifiedForSlotOrQuestion")
	}

	// 5. VerifyAnswerSelfConsistency detects contradiction vs consistency vs conservative skip.
	badSelf, err := VerifyAnswerSelfConsistency(ctx, py, "$x = 2$", "由 $2x + 4 = 6$ 移项解得 $x = 1$，故选 A。")
	if err != nil || badSelf.Consistent == nil || *badSelf.Consistent || badSelf.ExtractedConclusion != "x = 1" {
		t.Fatalf("expected contradiction detection, got %+v err=%v", badSelf, err)
	}
	okSelf, err := VerifyAnswerSelfConsistency(ctx, py, "$10 m/s$", "代入速度公式计算，因此 $36 km/h$。")
	if err != nil || okSelf.Consistent == nil || !*okSelf.Consistent {
		t.Fatalf("expected consistent verification, got %+v err=%v", okSelf, err)
	}
	skipChoice, err := VerifyAnswerSelfConsistency(ctx, py, "B", "综上选 B。")
	if err != nil || skipChoice.Consistent != nil {
		t.Fatalf("choice answer must conservatively return nil, got %+v err=%v", skipChoice, err)
	}
}
