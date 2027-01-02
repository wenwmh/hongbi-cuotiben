package history

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestFromQueryIncludeUndatedAndMultiModuleSnapshotSQLContract(t *testing.T) {
	now := time.Date(2026, 11, 2, 10, 0, 0, 0, time.FixedZone("CST", 8*3600))
	for _, tc := range []struct {
		raw  string
		want bool
	}{
		{"", false},
		{"false", false},
		{"0", false},
		{"true", true},
		{"1", true},
	} {
		vals := url.Values{"window": {"quarter"}}
		if tc.raw != "" {
			vals.Set("includeUndated", tc.raw)
		}
		f := FromQuery(vals)
		if err := f.Validate(now); err != nil {
			t.Fatalf("Validate(%q): %v", tc.raw, err)
		}
		if f.IncludeUndated != tc.want {
			t.Fatalf("FromQuery includeUndated=%q -> %v, want %v", tc.raw, f.IncludeUndated, tc.want)
		}
	}

	sq := StoredQuestion{
		PaperItemID: "pi-mod2-q1",
		PoolStatus:  "verified",
		OrderIndex:  5,
		StoredBody:  StoredBody{SnapshotText: SnapshotText{No: "1.", StemLatex: "模块二第1题"}},
	}
	raw, err := json.Marshal(sq)
	if err != nil {
		t.Fatalf("marshal StoredQuestion: %v", err)
	}
	if !strings.Contains(string(raw), `"paperItemId":"pi-mod2-q1"`) || !strings.Contains(string(raw), `"orderIndex":5`) {
		t.Fatalf("expected paperItemId and orderIndex in StoredQuestion JSON, got %s", string(raw))
	}
	if !strings.Contains(attemptsSQL, "entry->>'paperItemId'") || !strings.Contains(attemptsSQL, "entry->'orderIndex'") {
		t.Fatalf("attemptsSQL missing slot/orderIndex snapshot matching clauses")
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestConfirmedMistakeSQLExcludesGradingAnomaliesAndPlaceholderQuestionNos(t *testing.T) {
	if !strings.Contains(ConfirmedMistakeSQL, "s.grading_anomalies") ||
		!strings.Contains(ConfirmedMistakeSQL, "jsonb_array_length(s.grading_anomalies)") {
		t.Fatalf("ConfirmedMistakeSQL missing grading_anomalies filter: %s", ConfirmedMistakeSQL)
	}
	if !strings.Contains(ConfirmedMistakeSQL, "未识别") || !strings.Contains(ConfirmedMistakeSQL, "无法识别") {
		t.Fatalf("ConfirmedMistakeSQL missing placeholder question_no filter: %s", ConfirmedMistakeSQL)
	}
}
