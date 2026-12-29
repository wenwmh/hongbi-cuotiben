package extract

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

func TestDecodePrintedAndUnscoredQuestions(t *testing.T) {
	rows, err := decodeExtractedWindowQuestions(map[string]any{"questions": []any{
		map[string]any{"no": "1", "stemLatex": "无印刷分值"},
		map[string]any{"no": "2", "stemLatex": "仅作掌握度判断", "maxScore": 0,
			"rubric": []any{map[string]any{"step": "计算", "points": 5}},
			"parts":  []any{map[string]any{"partNo": "(1)", "stemLatex": "求解", "rubric": []any{map[string]any{"step": "求解", "points": 5}}}},
		},
		map[string]any{"no": "3", "stemLatex": "按卷面计分", "maxScore": 7},
		map[string]any{"no": "4", "stemLatex": "仅小问有分值", "parts": []any{
			map[string]any{"partNo": "(1)", "stemLatex": "甲", "maxScore": 2},
			map[string]any{"partNo": "(2)", "stemLatex": "乙", "maxScore": 4},
		}},
	}}, []agent.PageImage{{Page: 1}}, false)
	if err != nil || len(rows) != 4 {
		t.Fatalf("decode: %+v %v", rows, err)
	}
	if len(rows[1].Rubric) != 0 || len(rows[1].Parts) != 1 || string(rows[1].Parts[0].Rubric) != "[]" {
		t.Fatalf("unscored rubric %+v", rows[1])
	}
	for i, want := range []float64{0, 0, 7, 6} {
		if rows[i].MaxScore != want {
			t.Errorf("question %d got %g want %g", i+1, rows[i].MaxScore, want)
		}
	}
}
