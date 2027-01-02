package agent

import (
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestMathWitnessShiftLeftBidirectionalSubQuestionsUnscopedLockAndMixedClauses(t *testing.T) {
	validReceipt := "math-v1.aaaaaaaaaaaaaaaa." + strings.Repeat("b", 64)
	trueBool := true
	falseBool := false

	// 1. [P0 3.1] Unscoped falsification MUST NOT be bypassed by adding an unrelated scoped call (e.g. question_no="99").
	s1 := NewMathWitnessSession()
	s1.RecordWithDetails("",
		pytools.MathWitnessVerifyRequest{
			Queries:      []pytools.MathWitnessQuery{{Name: "q18", CandidateExpr: "5"}},
			Propositions: []string{"check_perp(A,B,C,D)"},
		},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: false,
			Queries:      []pytools.MathWitnessQueryResult{{Name: "q18", Verified: false, Counterexample: map[string]any{"t": 35}}},
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: false}},
		}, false, &falseBool,
	)
	// Model attempts to populate s.byQuestion["99"] so len(s.byQuestion) > 0:
	s1.RecordWithDetails("99",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q99", CandidateExpr: "1"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
			Queries:         []pytools.MathWitnessQueryResult{{Name: "q99", Verified: true}},
			MathGateReceipt: validReceipt,
		}, true, nil,
	)
	if !s1.IsQuestionPropositionFalsified("18") {
		t.Fatal("unscoped proposition falsification WAS BYPASSED on Q18 after dummy scoped Q99 call!")
	}
	if _, _, hit := s1.FindFalsifiedForQuestion("18", "5", nil); !hit {
		t.Fatal("unscoped value counterexample WAS BYPASSED on Q18 after dummy scoped Q99 call!")
	}
	// Single-question session (e.g. RecheckSingleQuestion) keeps unscoped proposition lock even if Q18 runs a query-only call.
	sSingle := NewMathWitnessSession()
	sSingle.SetWindowQuestionCount(1)
	sSingle.RecordWithDetails("",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_perp(A,B,C,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: false}},
		}, false, &falseBool,
	)
	sSingle.RecordWithDetails("18",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q18", CandidateExpr: "2"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
			Queries:         []pytools.MathWitnessQueryResult{{Name: "q18", Verified: true}},
			MathGateReceipt: validReceipt,
		}, true, nil,
	)
	if !sSingle.IsQuestionPropositionFalsified("18") || sSingle.IsAnswerVerifiedForQuestion("18", "2", nil) {
		t.Fatal("single-question session allowed scoped query call to wash unscoped proposition falsification!")
	}

	// 2. [P0 3.2] Bidirectional parent ("23") <-> sub-question ("23(1)", "23(2)") falsification & verification aggregation.
	sSubFals := NewMathWitnessSession()
	sSubFals.RecordWithDetails("23(2)",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q2", CandidateExpr: "2"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: false,
			Queries: []pytools.MathWitnessQueryResult{{Name: "q2", Verified: false, Counterexample: map[string]any{"t": 40}}},
		}, false, nil,
	)
	if _, _, hit := sSubFals.FindFalsifiedForQuestion("23", "(1) 见解析；(2) 2", nil); !hit {
		t.Fatal("sub-question 23(2) numeric counterexample MUST block parent question 23!")
	}

	sParentFals := NewMathWitnessSession()
	sParentFals.RecordWithDetails("23",
		pytools.MathWitnessVerifyRequest{
			Queries:      []pytools.MathWitnessQuery{{Name: "q2", CandidateExpr: "4"}},
			Propositions: []string{"check_perp(A,B,C,D)"},
		},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: false,
			Queries:      []pytools.MathWitnessQueryResult{{Name: "q2", Verified: false, Counterexample: map[string]any{"t": 40}}},
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: false}},
		}, false, &falseBool,
	)
	if !sParentFals.IsQuestionPropositionFalsified("23(1)") {
		t.Fatal("parent 23 proposition falsification MUST block flat sub-question 23(1)!")
	}
	if _, _, hit := sParentFals.FindFalsifiedForQuestion("23(2)", "4", nil); !hit {
		t.Fatal("parent 23 numeric counterexample MUST block flat sub-question 23(2)!")
	}

	// Legitimate per-part verification ("23(1)" proof + "23(2)" value) MUST validate parent "23".
	sPerPartOK := NewMathWitnessSession()
	sPerPartOK.RecordWithDetails("23(1)",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_similar_tri(A,G,D,C,E,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions:    []pytools.MathWitnessPropositionResult{{Proposition: "check_similar_tri(A,G,D,C,E,D)", Holds: true}},
			MathGateReceipt: validReceipt,
		}, true, &trueBool,
	)
	sPerPartOK.RecordWithDetails("23(2)",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q2", CandidateExpr: "k"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
			Queries:         []pytools.MathWitnessQueryResult{{Name: "q2", Verified: true}},
			MathGateReceipt: validReceipt,
		}, true, nil,
	)
	if !sPerPartOK.IsAnswerVerifiedForQuestion("23", "(1) 见解析；(2) k", nil) {
		t.Fatal("parent 23 composite answer MUST be verified when 23(1) proof and 23(2) value both hold valid receipts")
	}

	// 3. [P2 3.4] Mixed "relational proof + numeric equality" in the same sub-question ("DE \parallel BC，DE = 4")
	// MUST require BOTH proof receipt AND numeric value verification!
	sMixed := NewMathWitnessSession()
	sMixed.RecordWithDetails("24",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_parallel(D,E,B,C)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions:    []pytools.MathWitnessPropositionResult{{Proposition: "check_parallel(D,E,B,C)", Holds: true}},
			MathGateReceipt: validReceipt,
		}, true, &trueBool,
	)
	for _, mixedAns := range []string{`DE \parallel BC，DE = 4`, `BE \perp CF 且 BE = 2k`} {
		if sMixed.IsAnswerVerifiedForQuestion("24", mixedAns, nil) {
			t.Fatalf("mixed answer %q MUST NOT pass with proof-only receipt when numeric value is unverified!", mixedAns)
		}
	}
	sMixed.RecordWithDetails("24",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q_de", CandidateExpr: "DE = 4"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
			Queries:         []pytools.MathWitnessQueryResult{{Name: "q_de", Verified: true}},
			MathGateReceipt: validReceipt,
		}, true, nil,
	)
	if !sMixed.IsAnswerVerifiedForQuestion("24", `DE \parallel BC，DE = 4`, nil) {
		t.Fatal("mixed answer 'DE \\parallel BC，DE = 4' MUST pass once both proof and value are verified")
	}
}
