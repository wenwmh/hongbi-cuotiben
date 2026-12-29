package extract

import "testing"

// @regression HB-REG-REAL-E2E-20261229
func TestDocxMasteryNoInferredPoints(t *testing.T) {
	for _, text := range []string{"求面积", "1. 求面积", "一、解答题\n1. 求面积"} {
		qs := ParseDocxQuestionsLocally(text, "", nil)
		if len(qs) != 1 || qs[0].MaxScore != 0 {
			t.Fatalf("local %q: %+v", text, qs)
		}
	}
	qs := ParseDocxQuestionsLocally("一、选择题（3分）\n1. 求面积\n2. （4分）求周长", "", nil)
	if len(qs) != 2 || qs[0].MaxScore != 3 || qs[1].MaxScore != 4 {
		t.Fatalf("printed scores: %+v", qs)
	}
	ai, err := decodeDocxAIQuestions(map[string]any{"questions": []any{
		map[string]any{"stemLatex": "求面积"}, map[string]any{"stemLatex": "求周长", "maxScore": 2.5},
	}}, nil, false)
	if err != nil || len(ai) != 2 || ai[0].MaxScore != 0 || ai[1].MaxScore != 2.5 {
		t.Fatalf("model scores: %+v, %v", ai, err)
	}
}
