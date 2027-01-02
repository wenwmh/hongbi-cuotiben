package history

import (
	"strings"
	"testing"
)

func TestSnapshotBitmapReview(t *testing.T) {
	id := "assignment"
	for _, tc := range []struct {
		flags             string
		released, allowed bool
	}{
		{"", false, false},
		{"", true, true},
		{`"poolStatus":"candidate",`, true, false},
		{`"poolStatus":"verified","figureSpoiler":true,`, true, false},
		{`"poolStatus":"verified",`, false, false},
		{`"poolStatus":"verified",`, true, true},
	} {
		raw := []byte(`{` + tc.flags + `"no":"1","stemLatex":"题干","figureKind":"illustration","figureKey":"photo"}`)
		a := Attempt{AssignmentID: &id, snapshot: raw, ShowAnswers: tc.released}
		q := a.Snapshot(func(s string) string { return s })
		if q == nil || (q.FigureKey != "") != tc.allowed {
			t.Fatalf("unexpected historical image for %+v: %+v", tc, q)
		}
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestPublicationProblemsDetectsAllDomainPlaceholderStems(t *testing.T) {
	identity := func(s string) string { return s }
	placeholders := []string{
		"",
		"第 3 题",
		"第3题",
		"(Word 试卷内容)",
		"（Word 试卷内容）",
		"第 2 题（自由直批占位，待补充原题干）",
		"第 4 题（纯答题卡占位）",
		"可在试卷校对台补全原题干",
		"题干待补全",
		"待补全",
	}
	for _, stem := range placeholders {
		q := StoredQuestion{
			PoolStatus: "verified",
			StoredBody: StoredBody{
				SnapshotText: SnapshotText{No: "3", StemLatex: stem, FigureKind: "none"},
			},
		}
		probs := q.PublicationProblems(identity)
		if len(probs) == 0 || !strings.Contains(strings.Join(probs, ";"), "缺少题干") {
			t.Fatalf("placeholder stem %q must be rejected by PublicationProblems, got %v", stem, probs)
		}
	}

	// Composite part carrying circled/placeholder stem must also be flagged.
	comp := StoredQuestion{
		PoolStatus: "verified",
		StoredBody: StoredBody{
			SnapshotText: SnapshotText{No: "18", StemLatex: "已知函数 $f(x)=x^2$", FigureKind: "none"},
		},
		Parts: []StoredPart{
			{ID: "p1", StoredBody: StoredBody{SnapshotText: SnapshotText{No: "(1)", StemLatex: "①", FigureKind: "none"}}},
		},
	}
	if probs := comp.PublicationProblems(identity); len(probs) == 0 || !strings.Contains(strings.Join(probs, ";"), "缺少题干") {
		t.Fatalf("placeholder part stem must be rejected, got %v", probs)
	}

	clean := StoredQuestion{
		PoolStatus: "verified",
		StoredBody: StoredBody{
			SnapshotText: SnapshotText{No: "1", StemLatex: "求解方程 $2x+1=5$", FigureKind: "none"},
		},
	}
	if probs := clean.PublicationProblems(identity); len(probs) != 0 {
		t.Fatalf("clean question must pass PublicationProblems, got %v", probs)
	}
}
