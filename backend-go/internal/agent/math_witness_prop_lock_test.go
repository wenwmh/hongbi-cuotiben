package agent

import (
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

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

// @regression HB-REG-CARBON-WAVE3-20270101
func TestMathWitnessPropositionExpressionLockAndParentChildPenetration(t *testing.T) {
	validReceipt := "math-v1.aaaaaaaaaaaaaaaa." + strings.Repeat("d", 64)
	trueBool := true
	falseBool := false

	// 1. Expression-level lock (scoped): falsify Lemma A, submit tautology "1 == 1" -> STILL locked;
	//    only re-verifying Lemma A with fullPass unlocks it.
	sess := NewMathWitnessSession()
	sess.SetWindowQuestionCount(5)
	sess.RecordWithDetails("23",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_eq(dist(A,B), dist(C,D))"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{
				{Proposition: "check_eq(dist(A,B), dist(C,D))", Holds: false},
			},
		}, false, &falseBool,
	)
	sess.RecordWithDetails("23",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"1 == 1"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions:    []pytools.MathWitnessPropositionResult{{Proposition: "1 == 1", Holds: true}},
			MathGateReceipt: validReceipt,
		}, true, &trueBool,
	)
	if !sess.IsQuestionPropositionFalsified("23") || sess.IsAnswerVerifiedForQuestion("23", "证明略", nil) {
		t.Fatal("tautology 1 == 1 must NOT wash falsified lemma A lock")
	}
	sess.RecordWithDetails("23",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_eq(dist(A,B), dist(C,D))"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions:    []pytools.MathWitnessPropositionResult{{Proposition: "check_eq(dist(A,B), dist(C,D))", Holds: true}},
			MathGateReceipt: validReceipt,
		}, true, &trueBool,
	)
	if sess.IsQuestionPropositionFalsified("23") || !sess.IsAnswerVerifiedForQuestion("23", "证明略", nil) {
		t.Fatal("re-verifying the exact falsified lemma A must clear lock")
	}

	// 2. Opaque *allPropsVerified==false without proposition list keeps lock permanently.
	opaque := NewMathWitnessSession()
	opaque.RecordWithDetails("19",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_perp(A,B,C,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
		}, false, &falseBool,
	)
	opaque.RecordWithDetails("19",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_perp(A,B,C,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions:    []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: true}},
			MathGateReceipt: validReceipt,
		}, true, &trueBool,
	)
	if !opaque.IsQuestionPropositionFalsified("19") || opaque.IsAnswerVerifiedForQuestion("19", "证明略", nil) {
		t.Fatal("opaque allPropsVerified=false without proposition list must remain locked")
	}

	// 3. Unscoped expression-level lock resists tautology washing too.
	uSess := NewMathWitnessSession()
	uSess.SetWindowQuestionCount(1)
	uSess.RecordWithDetails("",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_parallel(A,B,C,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_parallel(A,B,C,D)", Holds: false}},
		}, false, &falseBool,
	)
	uSess.RecordWithDetails("",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"1 == 1"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions:    []pytools.MathWitnessPropositionResult{{Proposition: "1 == 1", Holds: true}},
			MathGateReceipt: validReceipt,
		}, true, &trueBool,
	)
	if !uSess.IsQuestionPropositionFalsified("") || uSess.IsAnswerVerified("证明略", nil) {
		t.Fatal("unscoped tautology 1 == 1 must NOT wash falsified unscoped proposition")
	}
	uSess.RecordWithDetails("",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_parallel(A,B,C,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions:    []pytools.MathWitnessPropositionResult{{Proposition: "check_parallel(A,B,C,D)", Holds: true}},
			MathGateReceipt: validReceipt,
		}, true, &trueBool,
	)
	if uSess.IsQuestionPropositionFalsified("") || !uSess.IsAnswerVerified("证明略", nil) {
		t.Fatal("re-verifying the exact unscoped falsified proposition must unlock")
	}

	// 4. Parent unconditionally penetrates child falsification EVEN WHEN parent has its own passing receipt
	//    AND expectedQuestionCount > 1 (multi-question window), for both "23(1)" and "23.1",
	//    without bleeding into sibling "2" or "18".
	pc := NewMathWitnessSession()
	pc.SetWindowQuestionCount(6)
	// Parent "23" passes query "k" and gets a valid receipt
	pc.RecordWithDetails("23",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q", CandidateExpr: "k"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
			Queries:         []pytools.MathWitnessQueryResult{{Name: "q", Verified: true}},
			MathGateReceipt: validReceipt,
		}, true, nil,
	)
	// Child "23(1)" is falsified!
	pc.RecordWithDetails("23(1)",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_similar_tri(A,B,C,D,E,F)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_similar_tri(A,B,C,D,E,F)", Holds: false}},
		}, false, &falseBool,
	)
	// Sibling "2" and "18" pass cleanly
	pc.RecordWithDetails("2",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q2", CandidateExpr: "5"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
			Queries:         []pytools.MathWitnessQueryResult{{Name: "q2", Verified: true}},
			MathGateReceipt: validReceipt,
		}, true, nil,
	)
	if !pc.IsQuestionPropositionFalsified("23") {
		t.Fatal("parent 23 MUST penetrate child 23(1) falsified status even when parent 23 has passing state and expectedQuestionCount > 1")
	}
	if pc.IsAnswerVerifiedForQuestion("23", "k", nil) || pc.HasValidReceiptForQuestion("23") {
		t.Fatal("parent 23 MUST return unverified while child 23(1) is falsified")
	}
	if pc.IsQuestionPropositionFalsified("2") || !pc.IsAnswerVerifiedForQuestion("2", "5", nil) {
		t.Fatal("child 23(1) must NOT bleed into unrelated question 2")
	}
	// Dot sub-question "24.2" also penetrates parent "24"
	pc.RecordWithDetails("24.2",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_perp(P,Q,R,S)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(P,Q,R,S)", Holds: false}},
		}, false, &falseBool,
	)
	if !pc.IsQuestionPropositionFalsified("24") {
		t.Fatal("parent 24 MUST penetrate dot-child 24.2 falsified status")
	}
}
