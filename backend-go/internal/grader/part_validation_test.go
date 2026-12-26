package grader

import (
	"math"
	"testing"
)

func TestCompositeIdentityAndSteps(t *testing.T) {
	std := StandardItem{No: "1", MaxScore: 10, Parts: []StandardPartItem{
		{ID: "a", PartNo: "(1)", MaxScore: 5, Rubric: []RubricItem{{ID: "s1", Step: "A", Points: 2}, {ID: "s2", Step: "B", Points: 3}}},
		{ID: "b", PartNo: "(2)", MaxScore: 5},
	}}
	for _, tc := range []struct {
		name, first, second string
		one, two            float64
		valid               bool
	}{
		{"valid", "a", "b", 1, 2, true}, {"number only", "", "b", 1, 2, true},
		{"unknown", "unknown", "b", 1, 2, false}, {"swapped", "b", "a", 1, 2, false},
		{"duplicate", "a", "a", 1, 2, false}, {"offset", "a", "b", 4, -1, false},
		{"sum", "a", "b", 1, 1, false}, {"nan", "a", "b", math.NaN(), 2, false}, {"infinite", "a", "b", 1, math.Inf(1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			score, zero := 3.0, 0.0
			parts := []GradedPartResult{
				{PartID: tc.first, PartNo: "(1)", Score: &score, MaxScore: 5, Verdict: "partial", StepScores: []StepScoreItem{
					{StepID: "s1", Step: "A", Score: tc.one, MaxScore: 2}, {StepID: "s2", Step: "B", Score: tc.two, MaxScore: 3}}},
				{PartID: tc.second, PartNo: "(2)", Score: &zero, MaxScore: 5, Verdict: "wrong"},
			}
			row := GradedQuestion{QuestionNo: "1", Score: &score, MaxScore: 10, Status: "ok", Verdict: "partial", PartResults: parts}
			_, err := validateGradesPayload(map[string]any{"results": []GradedQuestion{row}}, 1, []StandardItem{std})
			if (err == nil) != tc.valid {
				t.Fatalf("payload: %v", err)
			}
			_, err = validateRecheckOutput(map[string]any{"agreed": true, "score": score, "maxScore": 10, "partResults": parts, "verdict": "partial"}, 10, nil, &std)
			if (err == nil) != tc.valid {
				t.Fatalf("recheck: %v", err)
			}
			rows, _ := ReconcileGradesWithAudit(map[string]GradedQuestion{"1": row}, []StandardItem{std}, true)
			if tc.valid {
				if rows[0].Status != "ok" || rows[0].PartResults[0].PartID != "a" {
					t.Fatalf("valid result: %+v", rows)
				}
			} else if rows[0].Status != "needs_review" || rows[0].Score != nil {
				t.Fatalf("accepted invalid result: %+v", rows)
			}
		})
	}
}

func TestSnakeChildStepsWithoutRubric(t *testing.T) {
	std := StandardItem{No: "1", MaxScore: 5, Parts: []StandardPartItem{{ID: "a", PartNo: "1", MaxScore: 5}}}
	a := map[string]any{"step_id": "s1", "step": "A", "score": 1, "max_score": 2}
	b := map[string]any{"step_id": "s2", "step": "B", "score": 2, "max_score": 3}
	part := map[string]any{"part_id": "a", "part_no": "1", "score": 3, "max_score": 5, "verdict": "partial", "step_scores": []any{a, b}}
	row := map[string]any{"question_no": "1", "verdict": "partial", "score": 3, "max_score": 5, "part_results": []any{part}}
	check := func(valid bool) {
		t.Helper()
		_, err := validateGradesPayload(map[string]any{"results": []any{row}}, 1, []StandardItem{std})
		if (err == nil) != valid {
			t.Fatalf("payload: %v", err)
		}
	}
	check(true)
	b["step_id"] = "s1"
	check(false)
	b["step_id"] = "s2"
	a["score"], b["score"] = 4, -1
	check(false)
}
