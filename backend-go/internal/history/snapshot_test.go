package history

import "testing"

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
