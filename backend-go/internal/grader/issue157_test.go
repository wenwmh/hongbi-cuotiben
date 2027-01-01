package grader

import (
	"encoding/json"
	"math"
	"testing"
)

func TestIssue157CompositeGuards(t *testing.T) {
	std := StandardItem{No: "1", MaxScore: 10, Parts: []StandardPartItem{
		{ID: "a", PartNo: "(1)", MaxScore: 5, Rubric: []RubricItem{{ID: "s1", Step: "A", Points: 2}, {ID: "s2", Step: "B", Points: 3}}},
		{ID: "b", PartNo: "(2)", MaxScore: 5},
	}}
	for _, tc := range []struct {
		name, a, b string
		x, y       float64
		valid      bool
	}{
		{"ok", "a", "b", 2, 1, true}, {"number-only", "", "", 1, 2, true},
		{"swapped", "b", "a", 2, 1, false}, {"unknown", "ghost", "b", 2, 1, false},
		{"duplicate", "a", "a", 2, 1, false}, {"cancel", "a", "b", 4, -1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parts := []map[string]any{
				{"part_id": tc.a, "part_no": "(1)", "verdict": "partial", "score": 3, "max_score": 5,
					"step_scores": []any{map[string]any{"step_id": "s1", "step": "A", "score": tc.x, "max_score": 2},
						map[string]any{"stepId": "s2", "step": "B", "score": tc.y, "maxScore": 3}}},
				{"partId": tc.b, "partNo": "(2)", "verdict": "wrong", "score": 0, "maxScore": 5},
			}
			row := map[string]any{"agreed": true, "question_no": "1", "score": 3, "max_score": 10, "verdict": "partial", "part_results": parts}
			if tc.name == "cancel" {
				row["partResults"] = parts
				delete(row, "part_results")
			}
			_, err := validateGradesPayload(map[string]any{"results": []any{row}}, 1, []StandardItem{std})
			if (err == nil) != tc.valid {
				t.Fatalf("primary validation: %v", err)
			}
			_, err = validateRecheckOutput(row, std.No, 10, nil, &std)
			if (err == nil) != tc.valid {
				t.Fatalf("recheck validation: %v", err)
			}
			var raw rawGradeRow
			data, _ := json.Marshal(row)
			if err := json.Unmarshal(data, &raw); err != nil {
				t.Fatal(err)
			}
			if raw.CamelParts != nil {
				raw.PartResults = raw.CamelParts
			}
			checked := CheckStandard(GradedQuestion{QuestionNo: "1", Score: raw.Score, MaxScore: 10, Verdict: "partial", Status: "ok", PartResults: convertRawPartResults(raw.PartResults)}, &std)
			if (checked.Status == "ok") != tc.valid || !tc.valid && checked.Score != nil {
				t.Fatalf("reconciled %+v", checked)
			}
		})
	}
	for _, score := range []float64{-1, 4, math.Inf(1), math.NaN()} {
		if err := validatePartSteps(GradedPartResult{StepScores: []StepScoreItem{{Step: "A", Score: score, MaxScore: 2}}}); err == nil {
			t.Fatalf("accepted %v without rubric", score)
		}
	}
}
