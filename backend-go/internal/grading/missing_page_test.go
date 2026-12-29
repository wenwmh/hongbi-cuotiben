package grading

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func TestUnlocatedMissingPageMarkers(t *testing.T) {
	r := sqlcgen.QuestionResult{Page: 1, Pages: []byte("[1]"), Verdict: "review"}
	if isUnlocatedMissedResult(r) || !isUnlocatedMissedResult(r, ReviewProjection{ReviewReasonCode: "missing_page"}) {
		t.Fatal("an explicit missing page reason must distinguish an otherwise ordinary review")
	}
	for _, comment := range []string{"AI 漏判本题", "疑似缺页未交", "未检测到第 3 页"} {
		r.Comment = comment
		if !isUnlocatedMissedResult(r) {
			t.Errorf("unrecognized marker %q", comment)
		}
	}
	r.TeacherOverridden = true
	if isUnlocatedMissedResult(r) {
		t.Fatal("a legacy comment should not override the teacher's localization")
	}
}
