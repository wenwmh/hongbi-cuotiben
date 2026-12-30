package grading

import (
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestAssessmentSourceFromTitle(t *testing.T) {
	for _, term := range []string{"期中", "期末", "月考", "统考", "模拟考", "阶段测"} {
		if sourceFromTitle("数学"+term) != "exam" || sourceFromTitle(term+"出门考") != "exit_ticket" {
			t.Fatal(term)
		}
	}
	if sourceFromTitle("随堂作业") != "homework" {
		t.Fatal("fallback")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestDuplicateClaimIndependentOfStudent(t *testing.T) {
	type row = sqlcgen.ListSubmissionAssetHashesByBatchIDRow
	a := row{SubmissionID: "a", Sha256: strings.Repeat("a", 64), PageIndex: 1}
	b := a
	if len(buildBatchDuplicatePages([]row{a, b}).Groups) != 0 {
		t.Fatal("self duplicate")
	}
	b.SubmissionID = "b"
	if len(buildBatchDuplicatePages([]row{a, b}).Groups) != 1 {
		t.Fatal("anonymous duplicate missing")
	}
	a.StudentID, b.StudentID = strPtr("student"), strPtr("student")
	c := row{SubmissionID: "a", Sha256: strings.Repeat("b", 64), PageIndex: 2}
	groups := buildBatchDuplicatePages([]row{a, b, c}).Groups
	if len(groups) != 1 || groups[0].Kind != "partial_duplicate" {
		t.Fatalf("%+v", groups)
	}
}
