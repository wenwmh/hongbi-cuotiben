package grading

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

func TestManualPartAdoption(t *testing.T) {
	std := []grader.StandardPartItem{{ID: "a", PartNo: "1", MaxScore: 5, Rubric: []grader.RubricItem{
		{ID: "s1", Step: "A", Points: 2}, {ID: "s2", Step: "B", Points: 3},
	}}}
	score := 3.0
	part := grader.GradedPartResult{PartNo: "1", Score: &score, MaxScore: 5, Verdict: "partial", StepScores: []grader.StepScoreItem{
		{StepID: "s1", Step: "A", Score: 1, MaxScore: 2}, {StepID: "s2", Step: "B", Score: 2, MaxScore: 3},
	}}
	check := func(valid bool) {
		t.Helper()
		normalized, err := validateCompositePartAdoption("partial", &score, 5, []grader.GradedPartResult{part}, nil, std)
		if (err == nil) != valid || (valid && normalized[0].PartID != "a") {
			t.Fatalf("manual adoption: %v, %v", normalized, err)
		}
	}
	check(true)
	part.PartID = "unknown"
	check(false)
	part.PartID = "a"
	part.StepScores[0].MaxScore = 3
	check(false)
	part.StepScores[0].MaxScore = 2
	part.StepScores[0].Score, part.StepScores[1].Score = 4, -1
	check(false)
}
