package pool_test

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// @regression HB-REG-REAL-E2E-20261229
func TestQuestionArchiveGateAndCatalog(t *testing.T) {
	e := setupPGEnv(t)
	ctx := t.Context()
	owner := e.teacher1
	const key = "questions/bitmap/figures/checked.png"
	data, err := base64.StdEncoding.DecodeString(makeTestPNGBase64(t, 127))
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.Put(ctx, key, data); err != nil {
		t.Fatal(err)
	}
	_, err = e.pg.Pool.Exec(ctx, `INSERT INTO questions(id,owner_id,stem_latex,figure_kind,figure_image_key,figure_svg,
 figure_tikz,structured_options,knowledge_points,created_at,updated_at) VALUES
 ('vector',$1,'计算面积','geometry','questions/vector/figures/private.png','<svg><circle r="3"/></svg>',
 'tikz-secret','[{"key":"A","contentLatex":"选择","figureSvg":"<svg><path/></svg>"}]','["面积"]',now(),now()),
 ('bitmap',$1,'插图','illustration',$2,NULL,NULL,'[]','[]',now(),now())`, owner.ID, key)
	if err != nil {
		t.Fatal(err)
	}
	paper, _ := seedPaperWithSlots(t, e.pg.Pool, owner.ID, "试卷", "done", []string{"vector"})
	summary := e.do(owner.Cookie, "GET", "/api/questions?summary=true", nil)
	for _, secret := range []string{"circle", "path", "tikz-secret", "private.png"} {
		if strings.Contains(summary.Body.String(), secret) {
			t.Fatalf("catalog leaked %s", secret)
		}
	}
	if !strings.Contains(summary.Body.String(), paper) || !strings.Contains(summary.Body.String(), `"hasFigureSvg":true`) {
		t.Fatal(summary.Body.String())
	}
	detail := e.do(owner.Cookie, "GET", "/api/questions/vector", nil)
	if !strings.Contains(detail.Body.String(), `"evidenceImageKey":"questions/vector/figures/private.png"`) {
		t.Fatal(detail.Body.String())
	}
	request := map[string]any{"questionIds": []string{"vector", "bitmap"}}
	if r := e.do(e.teacher2.Cookie, "POST", "/api/questions/archive/export", request); r.Code != 404 {
		t.Fatal(r.Code)
	}
	details := e.do(owner.Cookie, "POST", "/api/questions/details", request)
	if details.Code != 200 || !strings.Contains(details.Body.String(), "tikz-secret") {
		t.Fatal(details.Body.String())
	}
	exported := e.do(owner.Cookie, "POST", "/api/questions/archive/export", request)
	if exported.Code != 200 {
		t.Fatal(exported.Body.String())
	}
	raw := exported.Body.Bytes()
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil || len(zr.File) != 4 {
		t.Fatalf("invalid zip: %v", err)
	}
	for _, file := range zr.File {
		src, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(src)
		src.Close()
		if err != nil || bytes.Contains(content, []byte("questions/")) || bytes.Contains(content, []byte("private.png")) {
			t.Fatalf("unsafe export: %s", file.Name)
		}
	}
	req := httptest.NewRequest("POST", "/api/questions/archive/import", bytes.NewReader(raw))
	req.Header.Set("Origin", testOrigin)
	req.Header.Set("Content-Type", "application/zip")
	req.AddCookie(&http.Cookie{Name: crypto.SessionCookieName, Value: e.teacher2.Cookie})
	rec := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rec, req)
	if rec.Code != 201 {
		t.Fatalf("import: %d %s", rec.Code, rec.Body)
	}
	result := decodeJSON[struct {
		QuestionIDs []string
		Incomplete  int
	}](t, rec)
	if len(result.QuestionIDs) != 2 || result.Incomplete != 1 {
		t.Fatal(rec.Body.String())
	}
	get := func(i int) pool.PoolQuestionView {
		return decodeJSON[pool.PoolQuestionView](t, e.do(e.teacher2.Cookie, "GET", "/api/questions/"+result.QuestionIDs[i], nil))
	}
	v, b := get(0), get(1)
	if v.FigureSvg == nil || len(v.StructuredOptions) != 1 || v.StructuredOptions[0].FigureSvg == nil || v.PrimaryTopic != "面积" {
		t.Fatal(v)
	}
	if b.PoolStatus != "incomplete" || b.FigureImageKey == nil || !history.UnreviewedBitmap(*b.FigureImageKey) {
		t.Fatal(b)
	}
	// Real HTTP PATCH / verify MUST reject promoting an unreviewed docx-* bitmap to verified with 409!
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"patch errata verified", http.MethodPatch, "/api/questions/" + b.ID, map[string]any{"poolStatus": "verified"}},
		{"patch fork_variant verified", http.MethodPatch, "/api/questions/" + b.ID, map[string]any{"editMode": "fork_variant", "poolStatus": "verified"}},
		{"post verify", http.MethodPost, "/api/questions/" + b.ID + "/verify", nil},
	} {
		if r := e.do(e.teacher2.Cookie, tc.method, tc.path, tc.body); r.Code != http.StatusConflict {
			t.Fatalf("%s on docx-* unreviewed bitmap must return 409, got %d %s", tc.name, r.Code, r.Body.String())
		}
	}
	if bAfter := get(1); bAfter.PoolStatus != "incomplete" {
		t.Fatalf("unreviewed docx-* question must remain incomplete, got %q", bAfter.PoolStatus)
	}
	for id, want := range map[string]int{v.ID: http.StatusCreated, b.ID: http.StatusConflict} {
		resp := e.do(e.teacher2.Cookie, "POST", "/api/papers/assemble", map[string]any{
			"title": "归档组卷", "items": []map[string]string{{"questionId": id}},
		})
		if resp.Code != want {
			t.Fatalf("assemble %s: %d %s", id, resp.Code, resp.Body)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestStorageOrphansProtectsRetiredAndNestedKeys(t *testing.T) {
	e := setupPGEnv(t)
	ctx := t.Context()
	const route = "/api/admin/storage/orphans"
	for _, user := range []testUser{e.teacher1, e.student} {
		if r := e.do(user.Cookie, "POST", route, nil); r.Code != 403 {
			t.Fatal(r.Code)
		}
	}
	keys := []string{"uploads/t/retired.png", "uploads/t/crop.png", "uploads/t/option.png", "uploads/t/unreferenced.png", "uploads/t/fresh.png"}
	for i, key := range keys {
		if err := e.store.Put(ctx, key, []byte("data")); err != nil {
			t.Fatal(err)
		}
		if i != 4 {
			old := time.Now().Add(-48 * time.Hour)
			if err := os.Chtimes(filepath.Join(e.srv.Config().LocalStorageDir, key), old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	_, err := e.pg.Pool.Exec(ctx, `INSERT INTO questions(id,owner_id,pool_status,stem_latex,figure_kind,figure_image_key,created_at,updated_at)
 VALUES('q',$1,'candidate','题目','geometry',$2,now(),now())`, e.teacher1.ID, keys[0])
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.pg.Pool.Exec(ctx, `UPDATE questions SET figure_svg='<svg><path/></svg>',figure_image_key=$1,
 default_max_score=5, parts='[{"id":"p","partNo":"1","maxScore":5,"kind":"choice","stemLatex":"选择",
 "structuredOptions":[{"key":"A","figureImageKey":"uploads/t/option.png"}]}]' WHERE id='q'`, keys[1])
	if err != nil {
		t.Fatal(err)
	}
	patch := e.do(e.teacher1.Cookie, "PATCH", "/api/questions/q", map[string]string{
		"editMode": "errata", "figureSvg": `<svg><circle r="4"/></svg>`,
	})
	if patch.Code != http.StatusOK {
		t.Fatalf("edit: %d %s", patch.Code, patch.Body)
	}
	var edited bool
	err = e.pg.Pool.QueryRow(ctx, `SELECT figure_image_key IS NULL AND evidence_image_key=$1
 AND (SELECT count(*) FROM question_revisions WHERE question_id='q')=3 FROM questions WHERE id='q'`, keys[1]).Scan(&edited)
	if err != nil || !edited {
		t.Fatalf("edit lost evidence or revision: %v", err)
	}
	for _, dryRun := range []bool{true, false} {
		var body any
		if !dryRun {
			body = map[string]bool{"dryRun": false}
		}
		rec := e.do(e.admin.Cookie, "POST", route, body)
		report := decodeJSON[struct {
			DryRun                bool
			Files, Bytes, Deleted int
		}](t, rec)
		if rec.Code != 200 || report.DryRun != dryRun || report.Files != 1 || report.Bytes != 4 || dryRun != (report.Deleted == 0) {
			t.Fatal(rec.Code, rec.Body)
		}
		for i, key := range keys {
			_, err := e.store.Get(ctx, key, 1024)
			if i == 3 && !dryRun {
				if !errors.Is(err, storage.ErrNotFound) {
					t.Fatalf("orphan survived: %v", err)
				}
			} else if err != nil {
				t.Fatalf("lost %s: %v", key, err)
			}
		}
	}
}
