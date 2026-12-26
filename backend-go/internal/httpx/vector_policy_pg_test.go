package httpx_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestPGVectorAssemblyAndReclassification(t *testing.T) {
	f := newFixture(t, nil)
	f.seedUser("t1", "vector_teacher", "teacher", "StrongPass!1234", false, time.Time{})
	cookie := f.loginAs("vector_teacher", "StrongPass!1234")
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := f.pg.Pool.Exec(context.Background(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO questions (id,owner_id,pool_status,kind,default_max_score,stem_latex,figure_kind,created_at,updated_at)
        VALUES ('q1','t1','verified','written',5,'求面积','geometry',now(),now())`)
	assemble := func(want int) {
		t.Helper()
		rr := f.do(http.MethodPost, "/papers/assemble", map[string]any{
			"title": "组卷", "items": []map[string]string{{"questionId": "q1"}},
		}, cookie, nil)
		if rr.Code != want {
			t.Fatalf("assemble want %d, got %d %s", want, rr.Code, rr.Body)
		}
	}
	assemble(http.StatusConflict)
	exec(`INSERT INTO papers (id,owner_id,title,subject,source_files,answer_files,status,created_at,updated_at)
        VALUES ('p1','t1','原卷','数学','[]','[]','done',now(),now())`)
	exec(`INSERT INTO paper_items (id,paper_id,question_id,owner_id,order_index,no,max_score,created_at,updated_at)
        VALUES ('pq1','p1','q1','t1',0,'1',5,now(),now())`)
	reject := func(payload map[string]any) {
		t.Helper()
		for _, path := range []string{"/questions/q1", "/papers/p1/questions/pq1"} {
			rr := f.do(http.MethodPatch, path, payload, cookie, nil)
			if rr.Code != 400 || !strings.Contains(rr.Body.String(), "请先清除原卷裁片") {
				t.Fatalf("PATCH %s got %d %s", path, rr.Code, rr.Body)
			}
		}
	}
	svg := `<svg><circle r="2"/></svg>`
	opts := []map[string]any{{"key": "A", "contentLatex": "图形", "figureImageKey": "old.jpg", "figureSvg": svg}}
	exec(`UPDATE questions SET figure_svg=$1, structured_options=$2 WHERE id='q1'`, svg, opts)
	assemble(http.StatusConflict)
	reject(map[string]any{"figureKind": "illustration"})
	part := map[string]any{"id": "part1", "partNo": "1", "kind": "choice", "maxScore": 5, "stemLatex": "选择", "figureKind": "geometry", "figureSvg": svg, "structuredOptions": opts}
	parts := []map[string]any{part}
	exec(`UPDATE questions SET structured_options='[]', parts=$1 WHERE id='q1'`, parts)
	assemble(http.StatusConflict)
	reject(map[string]any{"figureKind": "illustration"})
	exec(`UPDATE questions SET figure_kind='illustration' WHERE id='q1'`)
	assemble(http.StatusConflict)
	part["figureKind"] = "illustration"
	reject(map[string]any{"parts": parts})
	delete(part, "figureKind")
	reject(map[string]any{"parts": parts})
	part["id"] = "renamed"
	reject(map[string]any{"parts": parts})
	delete(opts[0], "figureImageKey")
	part["figureKind"] = "geometry"
	rr := f.do(http.MethodPatch, "/questions/q1", map[string]any{"parts": parts}, cookie, nil)
	if rr.Code != 200 || !strings.Contains(rr.Body.String(), `"figureKind":"geometry"`) {
		t.Fatalf("clean vector edit: %d %s", rr.Code, rr.Body)
	}
	assemble(http.StatusCreated)
}
