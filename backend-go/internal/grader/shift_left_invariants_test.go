package grader

import (
	"testing"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestShiftLeft_DeterministicGatesNeverWashedByBlindRecheckMatrix(t *testing.T) {
	full10 := 10.0
	partial4 := 4.0
	partial1 := 1.0
	zero := 0.0
	half2 := 2.0

	stdSimple := &StandardItem{
		PaperItemID: "pq-1",
		No:          "1",
		Kind:        "written",
		MaxScore:    10,
		StemLatex:   "解方程 $x^2+x-2=0$",
		AnswerLatex: "x_1=1, x_2=-2",
	}
	stdChoice := &StandardItem{
		PaperItemID: "pq-choice",
		No:          "2",
		Kind:        "choice",
		MaxScore:    3,
		StemLatex:   "下列正确的是（ ）",
		AnswerLatex: "C",
	}
	stdConflict := &StandardItem{
		PaperItemID:   "pq-conflict",
		No:            "3",
		Kind:          "written",
		MaxScore:      8,
		StemLatex:     "求函数最值",
		AnswerLatex:   "5",
		AnalysisLatex: "[多窗口定锚答案冲突待核] 窗口1得5，窗口2得6",
		HasConflict:   true,
	}
	stdUnverGeo := &StandardItem{
		PaperItemID:        "pq-geo",
		No:                 "4",
		Kind:               "written",
		MaxScore:           10,
		StemLatex:          "如图，在正方形ABCD中，求证 CE=CF",
		AnswerLatex:        "CE=CF",
		AnalysisLatex:      "[几何答案未经数值沙箱验证]",
		UnverifiedGeometry: true,
	}
	stdComposite := &StandardItem{
		PaperItemID: "pq-comp",
		No:          "5",
		Kind:        "written",
		MaxScore:    10,
		StemLatex:   "已知二次函数",
		Parts: []StandardPartItem{
			{ID: "p1", PartNo: "(1)", Kind: "written", MaxScore: 4, AnswerLatex: "y=x^2-1"},
			{ID: "p2", PartNo: "(2)", Kind: "written", MaxScore: 6, AnswerLatex: "3"},
		},
	}

	type gateCase struct {
		name              string
		buildRow          func() (GradedQuestion, *StandardItem)
		wantHardReason    string
		wantTeacherPrompt bool
		wantMinAlts       int
	}

	cases := []gateCase{
		{
			name: "primary_status_needs_review_with_numeric_score",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "1",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "correct",
					Score:              &full10,
					MaxScore:           10,
					Status:             "needs_review",
					PrimaryStatus:      "needs_review",
					StudentAnswerLatex: "x_1=1, x_2=-2",
					QuestionToTeacher:  "手写推导跳步较大，请老师确认是否扣过程分",
					Alternatives: []ReadingOption{
						{Reading: "x_1=1, x_2=-2", Outcome: "partial", EarnedScore: &partial4, Rationale: "扣跳步过程分"},
					},
				}
				return CheckStandard(row, stdSimple), stdSimple
			},
			wantTeacherPrompt: true,
			wantMinAlts:       1,
		},
		{
			name: "g1_1_placeholder_question_no",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "未识别题号",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "correct",
					Score:              &full10,
					MaxScore:           10,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: "42",
				}
				return EnforceSafetyGates(row, nil), nil
			},
			wantHardReason: "placeholder_question_no",
		},
		{
			name: "g1_2_formal_or_draft_anchor_conflict",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "3",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "correct",
					Score:              floatPtr(8),
					MaxScore:           8,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: "5",
				}
				return CheckStandard(row, stdConflict), stdConflict
			},
			wantHardReason:    "anchor_conflict",
			wantTeacherPrompt: true,
		},
		{
			name: "g1_2_unverified_geometry_penalized_verdict",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "4",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "partial",
					Score:              &partial4,
					MaxScore:           10,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: "CE=CF",
				}
				return CheckStandard(row, stdUnverGeo), stdUnverGeo
			},
			wantHardReason:    "unverified_geometry_anchor",
			wantTeacherPrompt: true,
		},
		{
			name: "g1_4_atomic_binary_objective_partial_credit",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "2",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "partial",
					Score:              &partial1,
					MaxScore:           3,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: "C",
				}
				return CheckStandard(row, stdChoice), stdChoice
			},
			wantHardReason: "atomic_objective_partial",
		},
		{
			name: "g1_5_matched_conclusion_penalized_rational_quadratic_roots",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "1",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "wrong",
					Score:              &zero,
					MaxScore:           10,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: `x=\frac{-1\pm 3}{2}`,
					Comment:            "求根公式未化简，判错",
				}
				return CheckStandard(row, stdSimple), stdSimple
			},
			wantHardReason:    "matched_conclusion_penalized",
			wantTeacherPrompt: true,
		},
		{
			name: "g1_5_answer_symbol_mismatch_on_correct",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "1",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "correct",
					Score:              &full10,
					MaxScore:           10,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: "x_1=1, x_2=2",
				}
				return CheckStandard(row, stdSimple), stdSimple
			},
			wantHardReason:    "answer_symbol_mismatch",
			wantTeacherPrompt: true,
		},
		{
			name: "g1_5_composite_part_matched_conclusion_penalized",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "5",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "partial",
					Score:              &partial4,
					MaxScore:           10,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: "(1) y=x^2-1\n(2) 3",
					PartResults: []GradedPartResult{
						{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: &partial4, MaxScore: 4, StudentAnswerLatex: "y=x^2-1"},
						{PartID: "p2", PartNo: "(2)", Verdict: "wrong", Score: &zero, MaxScore: 6, StudentAnswerLatex: "3"},
					},
				}
				return CheckStandard(row, stdComposite), stdComposite
			},
			wantHardReason:    "part_matched_conclusion_penalized",
			wantTeacherPrompt: true,
		},
		{
			name: "fold_flat_rows_missing_composite_part",
			buildRow: func() (GradedQuestion, *StandardItem) {
				child := GradedQuestion{
					QuestionNo:         "5(1)",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "correct",
					Score:              &partial4,
					MaxScore:           4,
					Status:             "ok",
					PrimaryStatus:      "ok",
					StudentAnswerLatex: "y=x^2-1",
				}
				folded := FoldFlatRowsIntoCompositeParent(*stdComposite, []GradedQuestion{child})
				return folded, stdComposite
			},
			wantHardReason: "missing_composite_parts",
		},
		{
			name: "cross_window_duplicate_disagreement",
			buildRow: func() (GradedQuestion, *StandardItem) {
				w1 := GradedQuestion{
					QuestionNo: "1", Page: 1, Pages: []int{1}, Verdict: "correct",
					Score: &full10, MaxScore: 10, Status: "ok", PrimaryStatus: "ok", StudentAnswerLatex: "x_1=1, x_2=-2",
				}
				w2 := GradedQuestion{
					QuestionNo: "1", Page: 2, Pages: []int{2}, Verdict: "partial",
					Score: &half2, MaxScore: 10, Status: "ok", PrimaryStatus: "ok", StudentAnswerLatex: "1",
				}
				merged := MergeDuplicateQuestion(w1, w2)
				return merged, stdSimple
			},
			wantHardReason: "cross_window_needs_review",
		},
		{
			name: "cohort_consensus_recall_lock",
			buildRow: func() (GradedQuestion, *StandardItem) {
				row := GradedQuestion{
					QuestionNo:         "1",
					Page:               1,
					Pages:              []int{1},
					Verdict:            "wrong",
					Score:              &zero,
					MaxScore:           10,
					Status:             "needs_review",
					PrimaryStatus:      "ok",
					HardGateReason:     "cohort_consensus",
					StudentAnswerLatex: "1, -2",
					QuestionToTeacher:  "同班其他答卷相同答案获满分，请统一核定",
				}
				return row, stdSimple
			},
			wantHardReason:    "cohort_consensus",
			wantTeacherPrompt: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			row, std := tc.buildRow()
			if row.Status != "needs_review" {
				t.Fatalf("pre-recheck gate failed to hold row in needs_review: status=%q hardGate=%q", row.Status, row.HardGateReason)
			}
			if tc.wantHardReason != "" && row.HardGateReason != tc.wantHardReason {
				t.Fatalf("HardGateReason = %q, want %q", row.HardGateReason, tc.wantHardReason)
			}

			// Simulate a blind rechecker claiming 100% agreement with row's current reading/verdict/score.
			rc := &QuestionRecheck{
				Status:      "agreed",
				Agreed:      true,
				Verdict:     row.Verdict,
				Score:       row.Score,
				MaxScore:    row.MaxScore,
				StepScores:  row.StepScores,
				PartResults: row.PartResults,
				Evidence: ReviewEvidence{
					Reading: row.StudentAnswerLatex,
				},
			}
			audit := &RecheckAuditRecord{
				Status: RecheckAuditAgreed,
			}

			applyRecheck(&row, rc, audit, std)

			if row.Status != "needs_review" {
				t.Fatalf("WASH BUG: applyRecheck washed deterministic gate (%s) to status=%q!", tc.name, row.Status)
			}
			if tc.wantTeacherPrompt {
				if audit.Evidence == nil || audit.Evidence.QuestionToTeacher == "" {
					t.Fatalf("expected QuestionToTeacher preserved in audit.Evidence, got %+v", audit.Evidence)
				}
			}
			if tc.wantMinAlts > 0 {
				if audit.Evidence == nil || len(audit.Evidence.Alternatives) < tc.wantMinAlts {
					t.Fatalf("expected >= %d Alternatives preserved in audit.Evidence, got %+v", tc.wantMinAlts, audit.Evidence)
				}
			}
			if tc.wantHardReason == "cohort_consensus" {
				if audit.Evidence == nil || audit.Evidence.DecisionSource != "cohort_consensus" {
					t.Fatalf("expected DecisionSource=cohort_consensus preserved, got %+v", audit.Evidence)
				}
			}
		})
	}
}
