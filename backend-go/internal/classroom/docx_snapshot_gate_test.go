package classroom

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

func TestDocxSnapshotGateConflicts(t *testing.T) {
	row := func(no, kind, status string) sqlcgen.ListSnapshotQuestionsRow {
		return sqlcgen.ListSnapshotQuestionsRow{No: no, StemLatex: "求面积", FigureKind: kind, PoolStatus: status,
			OptionsJson: []byte("[]"), StructuredOptions: []byte("[]"), Parts: []byte("[]")}
	}
	rows := []sqlcgen.ListSnapshotQuestionsRow{
		row("第 2 题", "geometry", "verified"),
		row("3", "none", "verified"),
		row("4", "none", "incomplete"),
		row("5", "illustration", "candidate"),
		row("6", "", "candidate"),
		row("7", "unknown", "candidate"),
		row("8", "illustration", "verified"),
		row("9", "none", "verified"),
	}
	key := "private/raw"
	unsafe := `<svg><image href="answer.png"/></svg>`
	rows[0].FigureImageKey, rows[0].FigureSvg = &key, &unsafe
	rows[1].Parts = []byte(`[{"partNo":"（2）","stemLatex":"看图","figureKind":"chart","figureImageKey":"private/raw"},{"partNo":"3","stemLatex":" "}] `)
	rows[2].StemLatex = "  "
	rows[3].FigureImageKey = &key
	rows[4].StructuredOptions = []byte(`[{"key":"A","figureImageKey":"private/option"}]`)
	rows[5].Parts = []byte(`[{"partNo":"(4)","stemLatex":"小问","structuredOptions":[{"key":"A","figureImageKey":"private/nested"}]}]`)
	legacy := "papers/p/figures/docx-img_1-old.png"
	rows[6].FigureImageKey = &legacy
	rows[7].Parts = []byte(`[{"partNo":"1","stemLatex":"小问","figureSpoiler":true,"figureImageKey":"private/part"}]`)
	raw, keys, err := freezeQuestions(rows)
	status, ok := IsStatusError(err)
	if !ok || status.Status != http.StatusConflict || raw != nil || keys != nil {
		t.Fatalf("expected atomic conflict: %s %v %v", raw, keys, err)
	}
	for _, reason := range []string{
		"第 2 题缺少已核准的矢量配图", "第 3(2) 题缺少已核准的矢量配图", "第 3(3) 题缺少题干", "第 4 题缺少题干",
		"第 5 题配图待审核", "第 6 题配图待审核", "第 7(4) 题配图待审核", "第 8 题配图待审核", "第 9(1) 题配图待审核",
	} {
		if !strings.Contains(status.Message, reason) {
			t.Errorf("missing %q: %s", reason, status.Message)
		}
	}
}

func TestDocxSnapshotGateApprovedMedia(t *testing.T) {
	key := "private/reviewed"
	row := sqlcgen.ListSnapshotQuestionsRow{No: "1", StemLatex: "识图", FigureKind: "illustration", FigureImageKey: &key, PoolStatus: "verified",
		OptionsJson: []byte("[]"), StructuredOptions: []byte("[]"), Parts: []byte("[]")}
	vector := row
	svg := `<svg><circle r="5"/></svg>`
	vector.No, vector.FigureKind, vector.FigureSvg = "2", "geometry", &svg
	raw, keys, err := freezeQuestions([]sqlcgen.ListSnapshotQuestionsRow{row, vector})
	if err != nil || len(keys) != 1 || keys[0] != key {
		t.Fatal(keys, err)
	}
	views, err := studentQuestionSnapshot(sqlcgen.Assignment{ID: "a", QuestionSnapshot: raw}, nil)
	if err != nil || len(views) != 2 || views[0].FigureImageURL == nil || views[1].FigureImageURL != nil || views[1].FigureSVG == nil {
		t.Fatal(views, err)
	}
	body, _ := json.Marshal(views)
	if strings.Contains(string(body), "poolStatus") || strings.Contains(string(body), "private/") {
		t.Fatal(string(body))
	}
}

func TestDocxSnapshotGateHiddenAnswers(t *testing.T) {
	for _, flags := range []string{"", `"poolStatus":"candidate",`, `"poolStatus":"verified","figureNeedsReview":true,`} {
		raw := []byte(`[{` + flags + `"no":"1","stemLatex":"题干","figureKey":"private/raw","structuredOptions":[{"key":"A","figureKey":"private/opt"}],
			"parts":[{"id":"p","no":"1","stemLatex":"小问","figureKey":"private/part","structuredOptions":[{"key":"B","figureKey":"private/nested"}]}]}]`)
		qs, err := readQuestionSnapshot(raw)
		if err != nil || len(qs) != 1 || len(snapshotFigureKeys(qs)) != 0 || qs[0].FigureStorageKey("p", "B") != "" {
			t.Fatal(qs, err)
		}
		views, err := studentQuestionSnapshot(sqlcgen.Assignment{ID: "a", QuestionSnapshot: raw}, nil)
		body, _ := json.Marshal(views)
		if err != nil || strings.Contains(string(body), "/snapshot-figures/") {
			t.Fatal(string(body), err)
		}
	}
}

type snapshotPaperDB struct {
	sqlcgen.DBTX
	owner, kind string
	reads       int
}

func (db *snapshotPaperDB) QueryRow(context.Context, string, ...any) pgx.Row {
	db.reads++
	return db
}

func (db *snapshotPaperDB) Scan(dest ...any) error {
	// GetPaperByID selects owner_id and source_kind in columns 2 and 9.
	*dest[1].(*string) = db.owner
	*dest[8].(*string) = db.kind
	return nil
}

func TestDocxSnapshotGateLegacyPaper(t *testing.T) {
	const base = "/api/student/assignments/a/snapshot-figures/0"
	raw := []byte(`[
		{"no":"1","figureKind":"illustration","figureKey":"questions/q/figures/photo.jpg",
		 "parts":[{"id":"p","figureKey":"part","structuredOptions":[{"key":"A","figureKey":"nested"}]}]},
		{"no":"2","figureKey":"papers/p/figures/docx-old.png"},
		{"no":"3","figureKey":"mistakes/cropped/answer.jpg"},
		{"no":"4","poolStatus":"candidate","figureKey":"candidate"},
		{"no":"5","figureNeedsReview":true,"figureKey":"pending"},
		{"no":"6","figureKind":"geometry","figureSvg":"<svg><circle r=\"5\"/></svg>","figureKey":"crop"}
	]`)
	a := sqlcgen.Assignment{ID: "a", BatchID: "batch", OwnerID: "teacher", ClassID: "class", QuestionSnapshot: raw}
	paperID := "paper"
	batch := sqlcgen.GetBatchByIDRow{ID: a.BatchID, OwnerID: a.OwnerID, ClassID: &a.ClassID, PaperID: &paperID}
	db := &snapshotPaperDB{owner: a.OwnerID, kind: "library"}
	s := Service{q: sqlcgen.New(db)}
	approved := func() bool { return s.legacyPaperReviewed(t.Context(), a, batch) }
	views, err := studentQuestionSnapshot(a, approved)
	if err != nil || len(views) != 6 || db.reads != 1 || deref(views[0].FigureImageURL) != base ||
		deref(views[0].Parts[0].FigureImageURL) != base+"?partId=p" ||
		deref(views[0].Parts[0].StructuredOptions[0].FigureImageURL) != base+"?optionKey=A&partId=p" {
		t.Fatal(views, db.reads, err)
	}
	for _, view := range views[1:] {
		if view.FigureImageURL != nil {
			t.Errorf("unsafe URL on question %s", view.No)
		}
	}
	checkKeys := func(allow func() bool, want int) {
		t.Helper()
		qs, err := readSnapshotMedia(raw, allow)
		if err != nil || len(snapshotFigureKeys(qs)) != want || want > 0 && qs[0].FigureStorageKey("p", "A") != "nested" {
			t.Fatal(snapshotFigureKeys(qs), err)
		}
	}
	checkKeys(approved, 3)
	db.owner = "other"
	checkKeys(approved, 0)
	db.owner, db.kind = a.OwnerID, "draft"
	checkKeys(approved, 0)
	checkKeys(func() bool { return true }, 3)
	batch.PaperID = nil
	checkKeys(approved, 0)
}
