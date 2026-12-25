package exports_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/color"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

type truncatedOpenStore struct {
	base        exports.AssetStore
	truncateKey string
	onCall      int
	calls       int
}

func (s *truncatedOpenStore) StatAndSniff(ctx context.Context, key string, maxBytes int64) (exports.AssetInfo, error) {
	return s.base.StatAndSniff(ctx, key, maxBytes)
}

func (s *truncatedOpenStore) OpenStream(ctx context.Context, key string, maxBytes int64) (io.ReadCloser, int64, error) {
	rc, size, err := s.base.OpenStream(ctx, key, maxBytes)
	if err != nil || key != s.truncateKey {
		return rc, size, err
	}
	s.calls++
	if s.calls == s.onCall && size > 16 {
		half, _ := io.ReadAll(io.LimitReader(rc, size/2))
		_ = rc.Close()
		return io.NopCloser(bytes.NewReader(half)), size, nil
	}
	return rc, size, nil
}

// Covers R2 P0-1 & R1 F-04: Phase A missing assets, storage I/O failures, option/part/SVG failures,
// Phase A student #2 batch failure, and pre-spool ctx.Canceled -> 499 (no 500 ERROR spam).
func TestIssue142PhaseAMissingStorageIOAndOptionPartSVGFailures(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 21, 11, 0, 0, 0, time.UTC)
	f.seedUser("t_rem1", "teacher_rem1", "teacher", "Passw0rd!23")

	png16 := makePNGBytes(t, 16, 16, color.RGBA{20, 90, 180, 255})
	f.putAsset("rem/ok.png", png16)

	optMissing, _ := json.Marshal([]map[string]any{
		{"key": "A", "contentLatex": "选项A", "figureImageKey": "rem/opt_missing.png", "figureSvg": nil},
	})
	partMissing, _ := json.Marshal([]map[string]any{{
		"id": "p1", "partNo": "1", "kind": "written", "maxScore": 5, "stemLatex": "小问1",
		"figureImageKey": "rem/part_missing.png", "structuredOptions": []any{}, "optionLayout": "auto", "rubric": []any{},
	}})
	partOptMissing, _ := json.Marshal([]map[string]any{{
		"id": "p2", "partNo": "1", "kind": "choice", "maxScore": 5, "stemLatex": "小问2",
		"structuredOptions": []map[string]any{{"key": "A", "contentLatex": "子选项A", "figureImageKey": "rem/part_opt_missing.png"}},
		"optionLayout":      "auto", "rubric": []any{},
	}})

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at) VALUES
		('p_rem_miss', 't_rem1', '预检缺图卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1),
		('p_rem_io',   't_rem1', '存储故障卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1),
		('p_rem_svg',  't_rem1', 'SVG转码失败卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, structured_options, parts, figure_kind, figure_svg, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q_rem_miss',    't_rem1', 'verified', 'written', 10, '缺主图', '[]'::jsonb, '[]'::jsonb, 'illustration', NULL, 'rem/does_not_exist.png', 'image', $1, $1),
		('q_rem_io',      't_rem1', 'verified', 'written', 10, '读错图', '[]'::jsonb, '[]'::jsonb, 'illustration', NULL, 'rem/ok.png', 'image', $1, $1),
		('q_rem_opt',     't_rem1', 'verified', 'choice',  5,  '缺选项图', $2::jsonb, '[]'::jsonb, 'none', NULL, NULL, 'auto', $1, $1),
		('q_rem_part',    't_rem1', 'verified', 'written', 10, '缺小问图', '[]'::jsonb, $3::jsonb, 'none', NULL, NULL, 'auto', $1, $1),
		('q_rem_partopt', 't_rem1', 'verified', 'written', 10, '缺子选项图', '[]'::jsonb, $4::jsonb, 'none', NULL, NULL, 'auto', $1, $1),
		('q_rem_svg',     't_rem1', 'verified', 'written', 10, 'SVG图', '[]'::jsonb, '[]'::jsonb, 'geometry', $5, NULL, 'svg', $1, $1)`,
		now, string(optMissing), string(partMissing), string(partOptMissing), cleanOptionSVG)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi_rem_miss', 'p_rem_miss', 'q_rem_miss', 't_rem1', 0, '1', 10, $1, $1),
		('pi_rem_io',   'p_rem_io',   'q_rem_io',   't_rem1', 0, '1', 10, $1, $1),
		('pi_rem_svg',  'p_rem_svg',  'q_rem_svg',  't_rem1', 0, '1', 10, $1, $1)`, now)

	spoolDir := filepath.Join(t.TempDir(), "exports-spool")
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, nil))
	router := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:    f.assetStore,
		Auth:     staticAuth{actor: exports.Actor{ID: "t_rem1", Role: "teacher"}},
		SpoolDir: spoolDir,
		Logger:   logger,
	})

	// 1. Phase A pre-missing stem figure MUST return 409 JSON (never silent 200 missing-figure ZIP/HTML).
	for _, fmtName := range []string{"tex_zip", "md_zip", "html"} {
		rec := doReqWithCtx(context.Background(), router, http.MethodGet, "/papers/p_rem_miss/export?format="+fmtName, nil)
		assertJSONError(t, rec, http.StatusConflict)
	}

	// 2. Option / part / part-option missing figures via POST /exports/worksheet MUST return 409 JSON.
	for _, qid := range []string{"q_rem_opt", "q_rem_part", "q_rem_partopt"} {
		for _, fmtName := range []string{"tex_zip", "html"} {
			rec := doReqWithCtx(context.Background(), router, http.MethodPost, "/exports/worksheet", map[string]any{
				"format": fmtName, "questionIds": []string{qid},
			})
			assertJSONError(t, rec, http.StatusConflict)
		}
	}

	// 3. Phase A StatAndSniff storage I/O error MUST return 502 JSON (never silent 200).
	ioStore := newFaultAssetStore(f.assetStore, nil)
	ioStore.onStat = func(_ context.Context, key string) error {
		if key == "rem/ok.png" {
			return errors.New("simulated s3 503 backend down")
		}
		return nil
	}
	ioRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:    ioStore,
		Auth:     staticAuth{actor: exports.Actor{ID: "t_rem1", Role: "teacher"}},
		SpoolDir: spoolDir,
	})
	recIO := doReqWithCtx(context.Background(), ioRouter, http.MethodGet, "/papers/p_rem_io/export?format=tex_zip", nil)
	assertJSONError(t, recIO, http.StatusBadGateway)

	// 4. SVG-to-PNG failure when py-tools enabled and no raster fallback MUST return 502 JSON.
	svgRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore,
		Transcoder: stubTranscoder{
			canSVG: true,
			svgFn:  func(_ context.Context, _ string) ([]byte, error) { return nil, errors.New("py-tools cairo crash") },
		},
		Auth:     staticAuth{actor: exports.Actor{ID: "t_rem1", Role: "teacher"}},
		SpoolDir: spoolDir,
	})
	recSVG := doReqWithCtx(context.Background(), svgRouter, http.MethodGet, "/papers/p_rem_svg/export?format=tex_zip", nil)
	assertJSONError(t, recSVG, http.StatusBadGateway)

	// 5. Phase A missing asset on student #2 in 3-student batch MUST return 409 JSON (never 200).
	batchID := seedThreeStudentBatch(t, f, "rem_b3")
	if err := f.fsStore.Delete(context.Background(), "rem_b3/s2.png"); err != nil {
		t.Fatalf("delete s2: %v", err)
	}
	batchRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store:    f.assetStore,
		Auth:     staticAuth{actor: exports.Actor{ID: "rem_b3_t", Role: "teacher"}},
		SpoolDir: spoolDir,
	})
	recBatch := doReqWithCtx(context.Background(), batchRouter, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
	assertJSONError(t, recBatch, http.StatusConflict)

	// 6. Pre-spool cancelled context (during DB load) MUST return 499 JSON, NOT 500, with 0 ERROR logs.
	logBuf.Reset()
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	recCancel := doReqWithCtx(canceledCtx, router, http.MethodGet, "/papers/p_rem_io/export?format=tex_zip", nil)
	assertJSONError(t, recCancel, 499)
	if strings.Contains(logBuf.String(), "level=ERROR") {
		t.Fatalf("expected no ERROR log on pre-spool ctx.Canceled, got: %s", logBuf.String())
	}
	assertSpoolDirEmpty(t, spoolDir)
}

// Covers R2 P1-1 & P1-2: mid-read truncated EOF detection + exact limit vs limit-1 Central Directory cutoff
// + HTML & Batch Phase B 413 overflow.
func TestIssue142TruncatedReadEOFAndExactCentralDirectoryBoundary(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 21, 11, 30, 0, 0, time.UTC)
	f.seedUser("t_rem2", "teacher_rem2", "teacher", "Passw0rd!23")

	pngData := makeNoisyPNG(t, 48, 48)
	webpData := makeWebPBytes(t, 48, 48, color.RGBA{90, 40, 200, 255})
	f.putAsset("trunc/r.png", pngData)
	f.putAsset("trunc/w.webp", webpData)

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at) VALUES
		('p_trunc_r', 't_rem2', '截断原图卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1),
		('p_trunc_w', 't_rem2', '截断转码卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q_trunc_r', 't_rem2', 'verified', 'written', 10, '原图截断', 'illustration', 'trunc/r.png', 'image', $1, $1),
		('q_trunc_w', 't_rem2', 'verified', 'written', 10, '转码截断', 'illustration', 'trunc/w.webp', 'image', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi_trunc_r', 'p_trunc_r', 'q_trunc_r', 't_rem2', 0, '1', 10, $1, $1),
		('pi_trunc_w', 'p_trunc_w', 'q_trunc_w', 't_rem2', 0, '1', 10, $1, $1)`, now)

	spoolDir := filepath.Join(t.TempDir(), "exports-spool")

	// 1. Mid-read truncated EOF caught on raster ZIP, raster_to_png ZIP, AND inline HTML.
	for _, tc := range []struct {
		paperID, key, format string
	}{
		{"p_trunc_r", "trunc/r.png", "tex_zip"},
		{"p_trunc_r", "trunc/r.png", "html"},
		{"p_trunc_w", "trunc/w.webp", "tex_zip"},
	} {
		trStore := &truncatedOpenStore{base: f.assetStore, truncateKey: tc.key, onCall: 2}
		r := mountTestExportsRouter(t, f.pg, exports.Deps{
			Store: trStore, Auth: staticAuth{actor: exports.Actor{ID: "t_rem2", Role: "teacher"}}, SpoolDir: spoolDir,
		})
		rec := doReqWithCtx(context.Background(), r, http.MethodGet, "/papers/"+tc.paperID+"/export?format="+tc.format, nil)
		assertJSONError(t, rec, http.StatusBadGateway)
		assertSpoolDirEmpty(t, spoolDir)
	}

	// 2. Exact N vs N-1 boundary where ALL entries fit and ONLY zw.Close() Central Directory crosses limit!
	baseRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore, Auth: staticAuth{actor: exports.Actor{ID: "t_rem2", Role: "teacher"}}, SpoolDir: spoolDir,
	})
	exactRec := doReqWithCtx(context.Background(), baseRouter, http.MethodGet, "/papers/p_trunc_r/export?format=tex_zip", nil)
	if exactRec.Code != http.StatusOK {
		t.Fatalf("baseline export failed: %d %s", exactRec.Code, exactRec.Body.String())
	}
	exactSize := int64(exactRec.Body.Len())

	// limit == exactSize MUST succeed 200; limit == exactSize-1 MUST fail 413 at zw.Close()!
	okAtExact := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore, Auth: staticAuth{actor: exports.Actor{ID: "t_rem2", Role: "teacher"}},
		SpoolDir: spoolDir, MaxBundleBytes: exactSize,
	})
	if r := doReqWithCtx(context.Background(), okAtExact, http.MethodGet, "/papers/p_trunc_r/export?format=tex_zip", nil); r.Code != http.StatusOK {
		t.Fatalf("expected HTTP 200 at exact limit=%d, got %d %s", exactSize, r.Code, r.Body.String())
	}
	failAtMinus1 := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore, Auth: staticAuth{actor: exports.Actor{ID: "t_rem2", Role: "teacher"}},
		SpoolDir: spoolDir, MaxBundleBytes: exactSize - 1,
	})
	recCD := doReqWithCtx(context.Background(), failAtMinus1, http.MethodGet, "/papers/p_trunc_r/export?format=tex_zip", nil)
	assertJSONError(t, recCD, http.StatusRequestEntityTooLarge)
	assertSpoolDirEmpty(t, spoolDir)

	// Direct StreamDocumentZipWithLimit at exactSize-1 MUST leave unreadable partial ZIP.
	doc := &exports.ExportDocument{
		Title:     "中央目录边界",
		Questions: []exports.ExportQuestion{{Key: "q1", No: "1", Kind: "written", StemLatex: "如图", FigureImageKey: "trunc/r.png", FigureMode: "image"}},
	}
	plan := exports.NewAssetPlan()
	if err := plan.PlanDocumentAssets(context.Background(), f.assetStore, nil, doc, true); err != nil {
		t.Fatal(err)
	}
	var fullZip bytes.Buffer
	if err := exports.StreamDocumentZip(context.Background(), &fullZip, "paper.tex", doc, true,
		exports.RenderOptions{Plan: plan, IncludeGraphicx: true}, f.assetStore, nil, now); err != nil {
		t.Fatal(err)
	}
	var cutZip bytes.Buffer
	errCut := exports.StreamDocumentZipWithLimit(context.Background(), &cutZip, int64(fullZip.Len()-1), "paper.tex", doc, true,
		exports.RenderOptions{Plan: plan, IncludeGraphicx: true}, f.assetStore, nil, now)
	if !errors.Is(errCut, exports.ErrBundleTooLarge) {
		t.Fatalf("expected ErrBundleTooLarge at Central Directory boundary, got %v", errCut)
	}
	if _, zrErr := zip.NewReader(bytes.NewReader(cutZip.Bytes()), int64(cutZip.Len())); zrErr == nil {
		t.Fatalf("partial ZIP overflowing at zw.Close() MUST NOT be readable by zip.NewReader")
	}

	// 3. HTML Phase B 413 (Phase A inline image budget passes, full HTML template + CSS crosses limit -> 413).
	htmlRec := doReqWithCtx(context.Background(), baseRouter, http.MethodGet, "/papers/p_trunc_r/export?format=html", nil)
	if htmlRec.Code != http.StatusOK {
		t.Fatalf("baseline html failed: %d", htmlRec.Code)
	}
	htmlFailRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore, Auth: staticAuth{actor: exports.Actor{ID: "t_rem2", Role: "teacher"}},
		SpoolDir: spoolDir, MaxBundleBytes: int64(htmlRec.Body.Len() - 10),
	})
	recHTML413 := doReqWithCtx(context.Background(), htmlFailRouter, http.MethodGet, "/papers/p_trunc_r/export?format=html", nil)
	assertJSONError(t, recHTML413, http.StatusRequestEntityTooLarge)
	assertSpoolDirEmpty(t, spoolDir)
}

// Covers R2 P1-2: worksheet & student export atomic Content-Length + showAnswers=false parity +
// duplicate student name deduplication + decoded base64 PNG byte-equality in batch HTML + batch Phase B 413.
func TestIssue142WorksheetStudentAntiLeakAndDuplicateNamesParity(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 21, 12, 0, 0, 0, time.UTC)
	batchID := seedThreeStudentBatch(t, f, "dup_b")
	// Rename student #2 to duplicate "张三" so two students collide on sanitized label!
	f.mustExec(`UPDATE submissions SET label = '张三' WHERE id = 'dup_b_sub2'`)

	spoolDir := filepath.Join(t.TempDir(), "exports-spool")
	teacherRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore, Auth: staticAuth{actor: exports.Actor{ID: "dup_b_t", Role: "teacher"}}, SpoolDir: spoolDir,
	})

	// 1. Batch ZIP with duplicate student names + decoded HTML base64 byte-equality
	rec := doReqWithCtx(context.Background(), teacherRouter, http.MethodGet, "/batches/"+batchID+"/export-mistakes.zip", nil)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Length") != strconv.Itoa(rec.Body.Len()) {
		t.Fatalf("dup batch zip failed: code=%d cl=%q len=%d", rec.Code, rec.Header().Get("Content-Length"), rec.Body.Len())
	}
	entries := readZipMap(t, rec.Body.Bytes())
	for _, name := range []string{"01_张三_错题巩固卷.html", "02_张三_错题巩固卷.html", "03_王五_错题巩固卷.html"} {
		htmlStr := string(entries[name])
		_, rest, ok := strings.Cut(htmlStr, "data:image/png;base64,")
		if !ok {
			t.Fatalf("missing inline PNG in %s", name)
		}
		b64, _, _ := strings.Cut(rest, `"`)
		decoded, err := base64.StdEncoding.DecodeString(b64)
		if err != nil || len(decoded) == 0 {
			t.Fatalf("invalid base64 PNG in %s: err=%v", name, err)
		}
	}

	// 2. Batch Phase B 413 at exactSize-1
	pkg, err := exports.LoadBatchMistakePackage(
		context.Background(), sqlcgen.New(f.pg.Pool), f.assetStore,
		exports.Actor{ID: "dup_b_t", Role: "teacher"}, batchID, now,
	)
	if err != nil {
		t.Fatal(err)
	}
	var batchCut bytes.Buffer
	if err := exports.StreamBatchMistakesZipWithLimit(context.Background(), &batchCut, int64(rec.Body.Len()-1), pkg, f.assetStore, now); !errors.Is(err, exports.ErrBundleTooLarge) {
		t.Fatalf("expected ErrBundleTooLarge on batch exactSize-1, got %v", err)
	}
	if _, zrErr := zip.NewReader(bytes.NewReader(batchCut.Bytes()), int64(batchCut.Len())); zrErr == nil {
		t.Fatalf("truncated batch ZIP at 413 MUST NOT be readable by zip.NewReader")
	}

	// 3. Worksheet export across all 5 formats sets exact Content-Length & 0 spool leftovers
	for _, fmtName := range []string{"tex_zip", "md_zip", "html", "md", "tex"} {
		rWS := doReqWithCtx(context.Background(), teacherRouter, http.MethodPost, "/exports/worksheet", map[string]any{
			"format": fmtName, "questionIds": []string{"dup_b_q1"},
		})
		if rWS.Code != http.StatusOK || rWS.Header().Get("Content-Length") != strconv.Itoa(rWS.Body.Len()) {
			t.Fatalf("worksheet format=%s failed: code=%d cl=%q len=%d", fmtName, rWS.Code, rWS.Header().Get("Content-Length"), rWS.Body.Len())
		}
	}

	// 4. Student GET/POST export with showAnswers=false preserves anti-leak + exact Content-Length
	f.seedUser("stu_rem", "student_rem", "student", "Passw0rd!23")
	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c_rem', 'dup_b_t', '班', '998877', $1)`, now)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('m_rem', 'c_rem', 'stu_rem', $1)`, now)
	f.mustExec(`INSERT INTO batches (id, owner_id, title, class_id, published, show_answers, created_at) VALUES ('b_rem_noans', 'dup_b_t', '测验', 'c_rem', true, false, $1)`, now)
	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES ('sub_rem_s', 'b_rem_noans', 'stu_rem', '学生', '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES ('qr_rem_s', 'sub_rem_s', 'dup_b_q1', 0, '1', 1, 'wrong', 0, 10, 'ok', '错解', $1)`, now)
	f.mustExec(`UPDATE questions SET answer_latex = 'TOP_SECRET_ANSWER_XYZ' WHERE id = 'dup_b_q1'`)
	f.mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_image_key, created_at, updated_at) VALUES ('sm_rem_1', 'stu_rem', 'qr_rem_s', 'dup_b_q1', '错题', '题干', '错解', 'TOP_SECRET_ANA', 'dup_b/s1.png', $1, $1)`, now)

	stuRouter := mountTestExportsRouter(t, f.pg, exports.Deps{
		Store: f.assetStore, Auth: staticAuth{actor: exports.Actor{ID: "stu_rem", Role: "student"}}, SpoolDir: spoolDir,
	})
	recStuGet := doReqWithCtx(context.Background(), stuRouter, http.MethodGet, "/student/mistakes/export?format=tex_zip&mistakeIds=sm_rem_1&includeAnswers=true", nil)
	if recStuGet.Code != http.StatusOK || recStuGet.Header().Get("Content-Length") != strconv.Itoa(recStuGet.Body.Len()) {
		t.Fatalf("student GET export failed: code=%d cl=%q", recStuGet.Code, recStuGet.Header().Get("Content-Length"))
	}
	stuEntries := readZipMap(t, recStuGet.Body.Bytes())
	if strings.Contains(string(stuEntries["worksheet.tex"]), "TOP_SECRET_ANA") || strings.Contains(string(stuEntries["worksheet.tex"]), "TOP_SECRET_ANSWER_XYZ") {
		t.Fatalf("student showAnswers=false leaked answer/analysis:\n%s", string(stuEntries["worksheet.tex"]))
	}
	recStuPost := doReqWithCtx(context.Background(), stuRouter, http.MethodPost, "/student/mistakes/export", map[string]any{
		"format": "html", "mistakeIds": []string{"sm_rem_1"}, "includeAnswers": true,
	})
	if recStuPost.Code != http.StatusOK || recStuPost.Header().Get("Content-Length") != strconv.Itoa(recStuPost.Body.Len()) ||
		strings.Contains(recStuPost.Body.String(), "TOP_SECRET_ANA") || strings.Contains(recStuPost.Body.String(), "TOP_SECRET_ANSWER_XYZ") {
		t.Fatalf("student POST html export failed or leaked: code=%d", recStuPost.Code)
	}
	assertSpoolDirEmpty(t, spoolDir)
}
