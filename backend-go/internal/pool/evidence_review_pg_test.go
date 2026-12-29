package pool_test

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
)

// @regression HB-REG-REAL-E2E-20261229
func TestEvidenceAccessAndLegacyPaperIllustration(t *testing.T) {
	e := setupPGEnv(t)
	ctx := t.Context()
	owner := e.teacher1
	e.execSearchFixture(`INSERT INTO questions(id,owner_id,stem_latex,figure_kind,created_at,updated_at)
 VALUES ('q',$1,'几何','geometry',now(),now()), ('i',$1,'配图','illustration',now(),now())`, owner.ID)
	paper, slots := seedPaperWithSlots(t, e.pg.Pool, owner.ID, "原卷", "done", []string{"q", "i"})
	base := "papers/" + paper + "/questions/"
	stem := base + slots[0] + "/figures/stem.png"
	opt := base + slots[0] + "/figures/option.png"
	image := base + slots[1] + "/figures/illustration.png"
	png, err := base64.StdEncoding.DecodeString(makeTestPNGBase64(t, 77))
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{stem, opt, image} {
		if err := e.store.Put(ctx, key, png); err != nil {
			t.Fatal(err)
		}
	}
	e.execSearchFixture(`UPDATE questions SET figure_image_key=$1,figure_svg='<svg><circle r="2"/></svg>',
 structured_options=jsonb_build_array(jsonb_build_object('key','A','figureImageKey',$2::text,'figureSvg','<svg><path/></svg>')),
 updated_at=clock_timestamp() WHERE id='q'`, stem, opt)
	e.execSearchFixture(`UPDATE questions SET structured_options=jsonb_build_array(jsonb_build_object(
 'key','A','contentLatex','选项','figureImageKey',$1::text)) WHERE id='i'`, image)
	rec := e.do(owner.Cookie, "POST", "/api/questions/archive/export", map[string]any{"questionIds": []string{"i"}})
	if rec.Code != 200 {
		t.Fatalf("export: %d %s", rec.Code, rec.Body)
	}
	zr, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len()))
	if err != nil || len(zr.File) != 2 {
		t.Fatalf("legacy option image missing: %v", err)
	}
	e.execSearchFixture(`DELETE FROM papers WHERE id=$1`, paper)
	for _, key := range []string{stem, opt} {
		path := "/api/assets/" + key
		resp := e.do(owner.Cookie, "GET", path, nil)
		if resp.Code != 200 || !bytes.Equal(resp.Body.Bytes(), png) {
			t.Fatalf("owner evidence: %d %s", resp.Code, resp.Body)
		}
		for _, user := range []testUser{e.student, e.teacher2} {
			if resp := e.do(user.Cookie, "GET", path, nil); resp.Code != 404 && resp.Code != 403 {
				t.Errorf("unexpected access: %d", resp.Code)
			}
		}
	}
	if resp := e.do(owner.Cookie, "GET", "/api/assets/"+image, nil); resp.Code != 404 {
		t.Fatalf("access exceeded evidence keys: %d", resp.Code)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestOrphanScanChunkedDefaultAndBusyCleanup(t *testing.T) {
	e := setupPGEnv(t)
	ctx := t.Context()
	const path = "/api/admin/storage/orphans"
	const key = "uploads/t/unused.png"
	if err := e.store.Put(ctx, key, []byte("img")); err != nil {
		t.Fatal(err)
	}
	stamp := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(filepath.Join(e.srv.Config().LocalStorageDir, key), stamp, stamp); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", path, http.NoBody)
	req.ContentLength = -1
	req.TransferEncoding = []string{"chunked"}
	req.Header.Set("Origin", testOrigin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: crypto.SessionCookieName, Value: e.admin.Cookie})
	rec := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rec, req)
	if rec.Code != 200 || !decodeJSON[struct{ DryRun bool }](t, rec).DryRun {
		t.Fatalf("scan: %d %s", rec.Code, rec.Body)
	}
	tx, err := e.pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `LOCK TABLE mistakes IN ROW EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	resp := e.do(e.admin.Cookie, "POST", path, map[string]bool{"dryRun": false})
	if resp.Code != http.StatusConflict {
		t.Fatalf("cleanup: %d %s", resp.Code, resp.Body)
	}
	if _, err := e.store.Get(ctx, key, 100); err != nil {
		t.Fatal(err)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestPanelRegionsSurvivePaperEditAndReboundVariant(t *testing.T) {
	e := setupPGEnv(t)
	owner := e.teacher1
	ctx := t.Context()
	e.execSearchFixture(`INSERT INTO questions(id,owner_id,stem_latex,figure_kind,figure_svg,figure_image_key,parts,
 default_max_score,usage_count,created_at,updated_at)
 VALUES ('q',$1,'解题','geometry','<svg><path/></svg>','stem.png',
 '[{"id":"p","partNo":"1","kind":"choice","stemLatex":"如图","maxScore":5,"figureKind":"geometry",
 "figureSvg":"<svg><path/></svg>","figureImageKey":"p.png","structuredOptions":[
 {"key":"A","contentLatex":"甲","figureSvg":"<svg><circle/></svg>","figureImageKey":"a.png"},
 {"key":"B","contentLatex":"乙"}]}]',5,1,now(),now())`, owner.ID)
	paper, slots := seedPaperWithSlots(t, e.pg.Pool, owner.ID, "试卷", "done", []string{"q"})
	slot := slots[0]
	e.execSearchFixture(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,width_px,height_px,full_image_key,preview_image_key)
 VALUES ('page','paper',$1,'set',1,100,100,'full','preview')`, paper)
	e.execSearchFixture(`INSERT INTO spatial_regions(id,document_page_id,target_type,target_id,sub_key,bbox_norm,crop_image_key)
 VALUES ('stem','page','question_stem_figure',$1,'','[0,0,100,100]','stem.png'),
 ('part','page','part_figure',$1,'p','[0,0,100,100]','p.png'),
 ('option','page','part_option_figure',$1,'p:A','[0,0,100,100]','a.png'),
 ('stale','page','part_option_figure',$1,'p:B','[0,0,100,100]','removed.png')`, slot)
	check := func(path string, body map[string]string) {
		t.Helper()
		resp := e.do(owner.Cookie, "PATCH", path, body)
		if resp.Code != 200 {
			t.Fatalf("edit %s: %d %s", path, resp.Code, resp.Body)
		}
		var ok bool
		err := e.pg.Pool.QueryRow(ctx, `SELECT q.evidence_image_key='stem.png'
    AND q.panel_evidence->>'part/p'='p.png' AND q.panel_evidence->>'part/p/option/A'='a.png'
    AND (SELECT array_agg(id ORDER BY id) FROM spatial_regions WHERE target_id=$1)=ARRAY['option','part','stem']
    FROM questions q JOIN paper_items pi ON pi.question_id=q.id WHERE pi.id=$1`, slot).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("region mismatch after %s: %v", path, err)
		}
	}
	check("/api/papers/"+paper+"/questions/"+slot, map[string]string{"editMode": "errata", "analysisLatex": "解析"})
	check("/api/questions/q", map[string]string{"editMode": "fork_variant", "rebindPaperItemId": slot, "analysisLatex": "变式"})
	check("/api/papers/"+paper+"/questions/"+slot, map[string]string{"editMode": "fork_variant", "analysisLatex": "再次变式"})
}
