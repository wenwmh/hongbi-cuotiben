package exports_test

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"image/color"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// Test 1: Post-preflight object deleted / read failure / transcode failure MUST NEVER yield
// HTTP 200, MUST NOT produce a zip.NewReader-readable archive, and MUST leave 0 spool files.
func TestIssue142PostPreflightAssetDeleteAndReadFailure(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 21, 10, 0, 0, 0, time.UTC)
	f.seedUser("t142_1", "teacher_142_1", "teacher", "Passw0rd!23")

	png16 := makePNGBytes(t, 16, 16, color.RGBA{12, 88, 196, 255})
	f.putAsset("i142/fig_del.png", png16)
	f.putAsset("i142/fig_err.png", png16)
	f.putAsset("i142/fig_webp.webp", makeWebPBytes(t, 16, 16, color.RGBA{30, 140, 60, 255}))

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at) VALUES
		('p142_del', 't142_1', '缺失图卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1),
		('p142_err', 't142_1', '读错图卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1),
		('p142_tr',  't142_1', '转码失败卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q142_del', 't142_1', 'verified', 'written', 10, '图1', 'illustration', 'i142/fig_del.png', 'image', $1, $1),
		('q142_err', 't142_1', 'verified', 'written', 10, '图2', 'illustration', 'i142/fig_err.png', 'image', $1, $1),
		('q142_tr',  't142_1', 'verified', 'written', 10, '图3', 'illustration', 'i142/fig_webp.webp', 'image', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi142_del', 'p142_del', 'q142_del', 't142_1', 0, '1', 10, $1, $1),
		('pi142_err', 'p142_err', 'q142_err', 't142_1', 0, '1', 10, $1, $1),
		('pi142_tr',  'p142_tr',  'q142_tr',  't142_1', 0, '1', 10, $1, $1)`, now)

	// 1A. Direct StreamDocumentZip: delete file between Phase A and Phase B -> error + unreadable ZIP!
	doc := &exports.ExportDocument{
		Title:     "直调流式缺图测试",
		Questions: []exports.ExportQuestion{{Key: "q1", No: "1", Kind: "written", StemLatex: "如图", FigureImageKey: "i142/fig_del.png", FigureMode: "image"}},
	}
	plan := exports.NewAssetPlan()
	if err := plan.PlanDocumentAssets(context.Background(), f.assetStore, nil, doc, true); err != nil {
		t.Fatalf("PlanDocumentAssets: %v", err)
	}
	if err := f.fsStore.Delete(context.Background(), "i142/fig_del.png"); err != nil {
		t.Fatalf("delete asset: %v", err)
	}
	var partialBuf bytes.Buffer
	streamErr := exports.StreamDocumentZip(context.Background(), &partialBuf, "paper.tex", doc, true,
		exports.RenderOptions{Plan: plan, IncludeGraphicx: true}, f.assetStore, nil, now)
	if !errors.Is(streamErr, exports.ErrAssetMissing) {
		t.Fatalf("expected ErrAssetMissing from StreamDocumentZip, got %v", streamErr)
	}
	if _, zrErr := zip.NewReader(bytes.NewReader(partialBuf.Bytes()), int64(partialBuf.Len())); zrErr == nil {
		t.Fatalf("partial ZIP MUST NOT be readable by archive/zip.NewReader when streaming failed")
	}

	// 1B. HTTP Handlers (tex_zip, md_zip, html): delete file after Phase A header sniff -> 409 JSON, 0 spool leftovers
	for _, format := range []string{"tex_zip", "md_zip", "html"} {
		f.putAsset("i142/fig_del.png", png16)
		spoolDir := filepath.Join(t.TempDir(), "exports-spool")
		delStore := newFaultAssetStore(f.assetStore, func(ctx context.Context, key string, callNum int) error {
			if key == "i142/fig_del.png" && callNum == 2 {
				_ = f.fsStore.Delete(ctx, key)
			}
			return nil
		})
		router := mountTestExportsRouter(t, f.pg, exports.Deps{
			Store:    delStore,
			Auth:     staticAuth{actor: exports.Actor{ID: "t142_1", Role: "teacher"}},
			SpoolDir: spoolDir,
		})
		rec := doReqWithCtx(context.Background(), router, http.MethodGet, "/papers/p142_del/export?format="+format, nil)
		assertJSONError(t, rec, http.StatusConflict)
		assertSpoolDirEmpty(t, spoolDir)
	}

	// 1C. HTTP Handler storage read failure -> 502 JSON, 0 spool leftovers
	spoolDirErr := filepath.Join(t.TempDir(), "exports-spool")
	errStore := newFaultAssetStore(f.assetStore, func(_ context.Context, key string, callNum int) error {
		if key == "i142/fig_err.png" && callNum == 2 {
			return errors.New("simulated storage I/O reset")
		}
		return nil
	})
	routerErr := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:    errStore,
		Auth:     staticAuth{actor: exports.Actor{ID: "t142_1", Role: "teacher"}},
		SpoolDir: spoolDirErr,
	})
	recErr := doReqWithCtx(context.Background(), routerErr, http.MethodGet, "/papers/p142_err/export?format=tex_zip", nil)
	assertJSONError(t, recErr, http.StatusBadGateway)
	assertSpoolDirEmpty(t, spoolDirErr)

	// 1D. HTTP Handler transcode failure -> 502 JSON (no silent 1x1 white PNG!), 0 spool leftovers
	spoolDirTr := filepath.Join(t.TempDir(), "exports-spool")
	routerTr := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore,
		Transcoder: stubTranscoder{rasterFn: func(_ context.Context, _ []byte, _ string) ([]byte, error) {
			return nil, errors.New("corrupt webp stream")
		}},
		Auth:     staticAuth{actor: exports.Actor{ID: "t142_1", Role: "teacher"}},
		SpoolDir: spoolDirTr,
	})
	recTr := doReqWithCtx(context.Background(), routerTr, http.MethodGet, "/papers/p142_tr/export?format=tex_zip", nil)
	assertJSONError(t, recTr, http.StatusBadGateway)
	assertSpoolDirEmpty(t, spoolDirTr)
}

// Test 2: Real transcoded PNG + document body + ZIP overhead exceeding MaxBundleBytes
// MUST abort before HTTP 200 with 413 Payload Too Large JSON and 0 spool leftovers.
func TestIssue142TranscodedRealBytesExceedBudget413(t *testing.T) {
	if exports.MaxBundleBytes != 128_000_000 {
		t.Fatalf("expected MaxBundleBytes=128000000, got %d", exports.MaxBundleBytes)
	}

	f := newExportFixture(t)
	now := time.Date(2026, 4, 21, 10, 0, 0, 0, time.UTC)
	f.seedUser("t142_2", "teacher_142_2", "teacher", "Passw0rd!23")

	// 2A. Real pure-Go WebP -> PNG expansion through HTTP handler with configurable budget.
	// Phase A sees compact lossy WebP (< budget), Phase B real pure-Go PNG + TeX + ZIP > budget -> 413!
	webpSmall := makeWebPBytes(t, 128, 128, color.RGBA{40, 120, 210, 255})
	noisyWebP := makeNoisyWebP(t, 256, 256)
	expandedPNG, err := (exports.DefaultTranscoder{}).RasterToPNG(context.Background(), noisyWebP, "image/webp")
	if err != nil {
		t.Fatalf("DefaultTranscoder.RasterToPNG: %v", err)
	}
	if len(noisyWebP) >= len(expandedPNG)-4096 {
		t.Fatalf("expected WebP->PNG expansion, got webp=%d png=%d", len(noisyWebP), len(expandedPNG))
	}
	budgetA := int64(len(noisyWebP)) + 4096 // strictly > pre-transcode WebP, strictly < transcoded PNG + TeX + ZIP
	f.putAsset("i142/expand.webp", noisyWebP)
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at)
		VALUES ('p142_exp', 't142_2', '转码超限卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ('q142_exp', 't142_2', 'verified', 'written', 10, '展开图题', 'illustration', 'i142/expand.webp', 'image', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pi142_exp', 'p142_exp', 'q142_exp', 't142_2', 0, '1', 10, $1, $1)`, now)

	spoolDirA := filepath.Join(t.TempDir(), "exports-spool")
	routerA := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:          f.assetStore,
		Transcoder:     exports.DefaultTranscoder{},
		Auth:           staticAuth{actor: exports.Actor{ID: "t142_2", Role: "teacher"}},
		SpoolDir:       spoolDirA,
		MaxBundleBytes: budgetA,
	})
	recA := doReqWithCtx(context.Background(), routerA, http.MethodGet, "/papers/p142_exp/export?format=tex_zip", nil)
	assertJSONError(t, recA, http.StatusRequestEntityTooLarge)
	assertSpoolDirEmpty(t, spoolDirA)

	// 2B. Literal default 128,000,000 byte budget test (30 tiny WebPs pass Phase A; 30 x 4.5MB PNG > 128MB -> 413!)
	bigPNG := make([]byte, 4_500_000)
	copy(bigPNG, makePNGBytes(t, 16, 16, color.RGBA{1, 2, 3, 255}))
	seedBulkPaper(t, f, "t142_2", "p142_128m", "128MB真实超限卷", "i142/w", ".webp", 30, webpSmall, false)

	spoolDirB := filepath.Join(t.TempDir(), "exports-spool")
	routerB := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:      f.assetStore,
		Transcoder: stubTranscoder{rasterFn: func(_ context.Context, _ []byte, _ string) ([]byte, error) { return bigPNG, nil }},
		Auth:       staticAuth{actor: exports.Actor{ID: "t142_2", Role: "teacher"}},
		SpoolDir:   spoolDirB, // MaxBundleBytes left 0 -> literal 128,000,000!
	})
	recB := doReqWithCtx(context.Background(), routerB, http.MethodGet, "/papers/p142_128m/export?format=tex_zip", nil)
	assertJSONError(t, recB, http.StatusRequestEntityTooLarge)
	assertSpoolDirEmpty(t, spoolDirB)
}

// Test 3: Class batch with 3 students; failure injected on student #2 MUST fail whole batch
// with non-200 JSON (never a partial 200 ZIP missing student #2/#3) and 0 spool leftovers.
func TestIssue142BatchMistakesThreeStudentsMidFailure(t *testing.T) {
	f := newExportFixture(t)
	batchID := seedThreeStudentBatch(t, f, "i142_b3")

	// Call #1 = Phase A header sniff; #2 = figures/ entry; #3 = student #2 EmitHTML inline image.
	spoolDir := filepath.Join(t.TempDir(), "exports-spool")
	failStu2 := newFaultAssetStore(f.assetStore, func(_ context.Context, key string, callNum int) error {
		if key == "i142_b3/s2.png" && callNum == 3 {
			return errors.New("injected student #2 asset read error")
		}
		return nil
	})

	// 3A. Direct StreamBatchMistakesZip: fails mid-student #2 and does NOT write Central Directory
	pkg, err := exports.LoadBatchMistakePackage(
		context.Background(), sqlcgen.New(f.pg.Pool), failStu2,
		exports.Actor{ID: "i142_b3_t", Role: "teacher"}, batchID, time.Now().UTC(),
	)
	if err != nil {
		t.Fatalf("LoadBatchMistakePackage: %v", err)
	}
	if len(pkg.Bundles) != 3 {
		t.Fatalf("expected 3 student bundles, got %d", len(pkg.Bundles))
	}
	var partialBatch bytes.Buffer
	batchErr := exports.StreamBatchMistakesZip(context.Background(), &partialBatch, pkg, failStu2, time.Now().UTC())
	if !errors.Is(batchErr, exports.ErrAssetReadFailed) {
		t.Fatalf("expected ErrAssetReadFailed on student #2, got %v", batchErr)
	}
	if _, zrErr := zip.NewReader(bytes.NewReader(partialBatch.Bytes()), int64(partialBatch.Len())); zrErr == nil {
		t.Fatalf("partial batch ZIP MUST NOT be readable by archive/zip.NewReader")
	}

	// 3B. HTTP GET /api/batches/{id}/export-mistakes.zip -> 502 JSON (NEVER 200), 0 spool leftovers
	failStu2HTTP := newFaultAssetStore(f.assetStore, func(_ context.Context, key string, callNum int) error {
		if key == "i142_b3/s2.png" && callNum == 3 {
			return storage.ErrNotFound
		}
		return nil
	})
	router := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:    failStu2HTTP,
		Auth:     staticAuth{actor: exports.Actor{ID: "i142_b3_t", Role: "teacher"}},
		SpoolDir: spoolDir,
	})
	rec := doReqWithCtx(context.Background(), router, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
	assertJSONError(t, rec, http.StatusConflict)
	assertSpoolDirEmpty(t, spoolDir)
}

// Test 4: Normal export integrity (all figures & all 3 students present + exact Content-Length),
// O(1) heap on ~10 MiB spool export, ctx cancel cleanup, and concurrency/disk-budget 503 throttling.
func TestIssue142NormalIntegrityMemoryCtxCancelAndSpoolLimits(t *testing.T) {
	f := newExportFixture(t)
	batchID := seedThreeStudentBatch(t, f, "i142_ok")
	spoolDir := filepath.Join(t.TempDir(), "exports-spool")

	router := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:    f.assetStore,
		Auth:     staticAuth{actor: exports.Actor{ID: "i142_ok_t", Role: "teacher"}},
		SpoolDir: spoolDir,
	})

	// 4A. Normal 3-student batch ZIP: HTTP 200 + exact Content-Length + all 3 students & 3 figures intact
	rec := doReqWithCtx(context.Background(), router, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("normal batch zip failed: %d %s", rec.Code, rec.Body.String())
	}
	if cl := rec.Header().Get("Content-Length"); cl != strconv.Itoa(rec.Body.Len()) {
		t.Fatalf("expected exact Content-Length=%d, got %q", rec.Body.Len(), cl)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "private, no-store" {
		t.Fatalf("expected Cache-Control private, no-store, got %q", cc)
	}
	entries := readZipMap(t, rec.Body.Bytes())
	for _, want := range []string{
		"00_全班错题汇总说明.txt",
		"01_张三_错题巩固卷.html", "01_张三_错题巩固卷.md",
		"02_李四_错题巩固卷.html", "02_李四_错题巩固卷.md",
		"03_王五_错题巩固卷.html", "03_王五_错题巩固卷.md",
	} {
		if len(entries[want]) == 0 {
			t.Fatalf("missing or empty zip entry %q; keys=%v", want, mapKeys(entries))
		}
	}
	figCount := 0
	for k, v := range entries {
		if strings.HasPrefix(k, "figures/") && len(v) > 0 {
			figCount++
		}
	}
	if figCount != 3 {
		t.Fatalf("expected 3 non-empty figures in batch zip, got %d (%v)", figCount, mapKeys(entries))
	}
	assertSpoolDirEmpty(t, spoolDir)

	// 4B. ~10 MiB HTTP spool export maintains O(1) heap and exact Content-Length
	pngHead := makePNGBytes(t, 16, 16, color.RGBA{5, 6, 7, 255})
	blob := make([]byte, 256*1024)
	copy(blob, pngHead)
	seedBulkPaper(t, f, "i142_ok_t", "p142_10m", "10MB大卷", "i142_10m/f", ".png", 40, blob, true)
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	rec10M := doReqWithCtx(context.Background(), router, http.MethodGet, "/papers/p142_10m/export?format=tex_zip", nil)
	if rec10M.Code != http.StatusOK || rec10M.Header().Get("Content-Length") != strconv.Itoa(rec10M.Body.Len()) {
		t.Fatalf("10MB export failed: code=%d cl=%q len=%d", rec10M.Code, rec10M.Header().Get("Content-Length"), rec10M.Body.Len())
	}
	// Release recorder body before checking residual heap so we measure handler overhead, not httptest buffer.
	rec10M = nil
	runtime.GC()
	runtime.ReadMemStats(&after)
	var delta int64
	if after.HeapAlloc > before.HeapAlloc {
		delta = int64(after.HeapAlloc - before.HeapAlloc)
	}
	if delta > 4*1024*1024 {
		t.Fatalf("expected O(1) residual heap delta < 4 MiB after 10 MiB spool export, got %d", delta)
	}
	assertSpoolDirEmpty(t, spoolDir)

	// 4C. Mid-stream ctx cancellation aborts immediately (499, never 200) and leaves 0 spool files
	cancelDir := filepath.Join(t.TempDir(), "exports-spool")
	entered := make(chan struct{}, 1)
	cancelStore := newFaultAssetStore(f.assetStore, func(ctx context.Context, key string, callNum int) error {
		if key == "i142_ok/s1.png" && callNum == 2 {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	})
	cancelRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:    cancelStore,
		Auth:     staticAuth{actor: exports.Actor{ID: "i142_ok_t", Role: "teacher"}},
		SpoolDir: cancelDir,
	})
	reqCtx, cancel := context.WithCancel(context.Background())
	var cancelRec *httptest.ResponseRecorder
	done := make(chan struct{})
	go func() {
		defer close(done)
		cancelRec = doReqWithCtx(reqCtx, cancelRouter, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
	}()
	<-entered
	cancel()
	<-done
	assertJSONError(t, cancelRec, 499)
	assertSpoolDirEmpty(t, cancelDir)

	// 4D. Concurrency cap (MaxConcurrentSpools=1) -> 2nd concurrent export returns 503 + Retry-After, 0 leftovers
	limDir := filepath.Join(t.TempDir(), "exports-spool")
	gateIn := make(chan struct{}, 1)
	gateOut := make(chan struct{})
	gateStore := newFaultAssetStore(f.assetStore, func(_ context.Context, key string, callNum int) error {
		if key == "i142_ok/s1.png" && callNum == 2 {
			gateIn <- struct{}{}
			<-gateOut
		}
		return nil
	})
	limRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:               gateStore,
		Auth:                staticAuth{actor: exports.Actor{ID: "i142_ok_t", Role: "teacher"}},
		SpoolDir:            limDir,
		MaxConcurrentSpools: 1,
	})
	var wg sync.WaitGroup
	wg.Add(1)
	var firstCode int
	go func() {
		defer wg.Done()
		r1 := doReqWithCtx(context.Background(), limRouter, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
		firstCode = r1.Code
	}()
	<-gateIn
	rec503 := doReqWithCtx(context.Background(), limRouter, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
	assertJSONError(t, rec503, http.StatusServiceUnavailable)
	if rec503.Header().Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After header on 503 spool saturation")
	}
	close(gateOut)
	wg.Wait()
	if firstCode != http.StatusOK {
		t.Fatalf("expected first request to complete 200, got %d", firstCode)
	}
	assertSpoolDirEmpty(t, limDir)

	// 4E. In-flight spool total byte budget cap -> 503 + Retry-After, 0 leftovers
	byteCapDir := filepath.Join(t.TempDir(), "exports-spool")
	byteCapRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:              f.assetStore,
		Auth:               staticAuth{actor: exports.Actor{ID: "i142_ok_t", Role: "teacher"}},
		SpoolDir:           byteCapDir,
		MaxSpoolTotalBytes: 1024, // smaller than 3-student batch ZIP
	})
	recByteCap := doReqWithCtx(context.Background(), byteCapRouter, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
	assertJSONError(t, recByteCap, http.StatusServiceUnavailable)
	if recByteCap.Header().Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After header on 503 spool byte budget exhaustion")
	}
	assertSpoolDirEmpty(t, byteCapDir)

	// 4F. All non-ZIP formats (html, md, tex, md_zip) also set exact Content-Length & 0 spool leftovers
	for _, fmtName := range []string{"html", "md", "tex", "md_zip"} {
		rFmt := doReqWithCtx(context.Background(), router, http.MethodGet, "/papers/p142_10m/export?format="+fmtName, nil)
		if rFmt.Code != http.StatusOK || rFmt.Header().Get("Content-Length") != strconv.Itoa(rFmt.Body.Len()) {
			t.Fatalf("format=%s failed: code=%d cl=%q len=%d", fmtName, rFmt.Code, rFmt.Header().Get("Content-Length"), rFmt.Body.Len())
		}
	}
	assertSpoolDirEmpty(t, spoolDir)
}
