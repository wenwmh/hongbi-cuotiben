package figures

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestFiguresRecropClearSync_FullParityAndRegressions(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	t1 := assets.Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	t2 := assets.Actor{ID: "u-t2", Username: "teacher2", Role: "teacher"}
	stu := assets.Actor{ID: "u-stu", Username: "student1", Role: "student"}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES
		($1, 'teacher1', 'teacher', 'h', '{}'::jsonb, now()),
		($2, 'teacher2', 'teacher', 'h', '{}'::jsonb, now()),
		($3, 'student1', 'student', 'h', '{}'::jsonb, now())`, t1.ID, t2.ID, stu.ID)

	sharedKey := "questions/shared/figures/shared.jpg"
	orphanOptKey := "questions/qMain/figures/orphan-opt-A.jpg"
	siblingStaleKey := "questions/qMain/figures/sibling-stale.jpg"
	page1Key := "papers/p1/pages/page-1-full.jpg"
	_ = store.Put(ctx, page1Key, makeWhiteJPEG(t, 400, 600, false))
	_ = store.Put(ctx, sharedKey, makeWhiteJPEG(t, 40, 40, false))
	_ = store.Put(ctx, orphanOptKey, makeWhiteJPEG(t, 40, 40, false))
	_ = store.Put(ctx, siblingStaleKey, makeWhiteJPEG(t, 40, 40, false))

	structOpts, _ := json.Marshal([]StructuredOption{
		{Key: "A", ContentLatex: "A", FigureImageKey: &orphanOptKey},
		{Key: "B", ContentLatex: "B"},
	})
	// Composite part with maxScore: 0 (R2 P0-2 strictObject regression!)
	partsJSON, _ := json.Marshal([]QuestionPart{
		{
			ID: "pt-1", PartNo: "(1)", Kind: "choice", MaxScore: 0, StemLatex: "Sub 1",
			OptionLayout: "in_stem_figure", AnswerLatex: "", AnalysisLatex: "", Rubric: json.RawMessage("[]"),
			StructuredOptions: []StructuredOption{{Key: "A", ContentLatex: ""}},
		},
	})

	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, created_at, updated_at) VALUES
		('p1', $1, 'P1', 'math', '[]'::jsonb, 2, 'done', now(), now()),
		('p2', $1, 'P2', 'math', '[]'::jsonb, 1, 'done', now(), now()),
		('pT2', $2, 'PT2', 'math', '[]'::jsonb, 1, 'done', now(), now())`, t1.ID, t2.ID)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, structured_options, option_layout, parts, figure_image_key, figure_mode, content_fingerprint, created_at, updated_at) VALUES
		('qMain', $1, 'math', 'choice', 'Main Q', $2::jsonb, 'in_stem_figure', $3::jsonb, $4, 'image', 'stale-fp', now(), now()),
		('qOther', $1, 'math', 'written', 'Other Q', '[]'::jsonb, 'auto', '[]'::jsonb, $4, 'image', '', now(), now()),
		('qForked', $1, 'math', 'choice', 'Forked Q', '[]'::jsonb, 'auto', '[]'::jsonb, $4, 'image', '', now(), now())`,
		t1.ID, string(structOpts), string(partsJSON), sharedKey)

	mustExec(`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, stem_latex, structured_options, option_layout, parts, figure_image_key, figure_mode, normalized_text, embedding_space, created_at, updated_at) VALUES
		('pq1', 'p1', $1, 'qMain', 0, '1', 'choice', 'Main Q', $2::jsonb, 'in_stem_figure', $3::jsonb, $4, 'image', 'norm-main-q', 'openai:text-embedding-3', now(), now()),
		('pq2', 'p2', $1, 'qMain', 0, '1', 'choice', 'Main Q', $2::jsonb, 'in_stem_figure', $3::jsonb, $4, 'image', '', '', now(), now())`,
		t1.ID, string(structOpts), string(partsJSON), sharedKey)

	// Linked mistakes: mLinked has figure_svg (MUST be preserved on stem recrop, R2 P1-2);
	// mForkedNoQR has question_result_id=NULL & question_id='qForked' (MUST NOT be clobbered, R1 P1-2)!
	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, published, created_at) VALUES ('b1', $1, 'p1', 'B1', true, now())`, t1.ID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ('s1', 'b1', $1, 'S1', '[]'::jsonb, 'done', now(), now())`, stu.ID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		('qrMain', 's1', 'pq1', 'qMain', 0, '1', 'wrong', 0, 5, 'ok', now())`)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_image_key, figure_svg, figure_mode, created_at, updated_at) VALUES
		('mLinked', $1, 'qrMain', 'pq1', 'qMain', 'M1', 'Main Q', $2, '<svg>keep</svg>', 'image', now(), now()),
		('mForkedNoQR', $1, NULL, 'pq1', 'qForked', 'M2', 'Forked Q', $2, NULL, 'image', now(), now())`,
		stu.ID, sharedKey)

	// Seed legacy pool spatial_region on p1 + AI IR metadata on pq1 + stale spatial_region on sibling p2!
	dp1 := DocumentPageIDFor("paper", "p1", "p1", 1)
	dp2 := DocumentPageIDFor("paper", "p2", "p2", 1)
	mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key) VALUES
		($1, 'paper', 'p1', 'p1', 1, 400, 600, $3, $3),
		($2, 'paper', 'p2', 'p2', 1, 400, 600, $3, $3)`, dp1, dp2, page1Key)
	mustExec(`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_image_key, diagram_ir_version, redraw_quality_score, verification_status) VALUES
		($1, $4, 'question_stem_figure', 'qMain', '', '[0,0,500,500]'::jsonb, NULL, NULL, NULL, 'page_mismatch_warning'),
		($2, $4, 'question_stem_figure', 'pq1', '', '[0,0,500,500]'::jsonb, NULL, 'ir-v1', 0.91, 'verified'),
		($3, $5, 'question_stem_figure', 'pq2', '', '[0,0,500,500]'::jsonb, $6, NULL, NULL, 'verified')`,
		SpatialRegionIDFor("question_stem_figure", "qMain", ""),
		SpatialRegionIDFor("question_stem_figure", "pq1", ""),
		SpatialRegionIDFor("question_stem_figure", "pq2", ""),
		dp1, dp2, siblingStaleKey)

	var v2CropHits atomic.Int32
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/image/crop-slice" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		v2CropHits.Add(1)
		var req pytools.CropSliceRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		outPath := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
		_ = os.MkdirAll(filepath.Dir(outPath), 0o755)
		cropBytes := makeWhiteJPEG(t, 120, 120, false)
		_ = os.WriteFile(outPath, cropBytes, 0o644)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(pytools.CropSliceResponse{
			Operation: req.Operation, OutputRelPath: req.OutputRelKey,
			Width: 120, Height: 120, Mime: "image/jpeg", Bytes: int64(len(cropBytes)),
		})
	}))
	defer pySrv.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}

	var curActor assets.Actor = t1
	svc, err := NewService(Deps{
		Pool:    h.Pool,
		Store:   store,
		PyTools: pyClient,
		Auth:    func(r *http.Request) (assets.Actor, error) { return curActor, nil },
		DataDir: dataDir,
		WorkDir: workDir,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	doReq := func(a assets.Actor, method, path, body string) (int, []byte) {
		curActor = a
		var rdr io.Reader
		if body != "" {
			rdr = strings.NewReader(body)
		}
		req, _ := http.NewRequest(method, srv.URL+path, rdr)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, b
	}

	// 0. StrictBBox rejects 3-element bbox array (R2 P2-3), cross-tenant DELETE rejected before lock (R1 P1-3)
	if st, _ := doReq(t1, http.MethodPost, "/api/papers/p1/questions/pq1/recrop-figure", `{"page":1,"bbox":[100,100,450]}`); st != 400 {
		t.Fatalf("expected 400 for 3-element bbox, got %d", st)
	}
	if st, _ := doReq(t2, http.MethodDelete, "/api/papers/pT2/questions/pq1/figure", ""); st != 404 {
		t.Fatalf("expected 404 for cross-tenant DELETE paper/pq mismatch, got %d", st)
	}

	// 1. Stem figure recrop: syncs qMain/pq2/mLinked, preserves mLinked.figure_svg, keeps mForkedNoQR untouched,
	// recomputes content_fingerprint + papers.full_latex, resets AI IR fields, prunes sibling p2 spatial_region!
	st, raw := doReq(t1, http.MethodPost, "/api/papers/p1/questions/pq1/recrop-figure", `{"page":1,"bbox":[100,100,450,450]}`)
	if st != 200 || v2CropHits.Load() < 1 {
		t.Fatalf("stem recrop failed: %d %s", st, string(raw))
	}
	var stemView PaperQuestionView
	_ = json.Unmarshal(raw, &stemView)
	if stemView.NormalizedText != "norm-main-q" || stemView.EmbeddingSpace != "openai:text-embedding-3" || !stemView.HasEmbedding {
		t.Fatalf("PaperQuestionView missing embedding fields (R2 P1-1): %+v", stemView)
	}
	if stemView.SpatialRegion == nil || stemView.SpatialRegion.DiagramIRVersion != nil || stemView.SpatialRegion.RedrawQualityScore != nil {
		t.Fatalf("expected UpsertSpatialRegion to reset AI IR fields (R2 P2-2): %+v", stemView.SpatialRegion)
	}

	var mLinkedSvg *string
	var mForkedKey, fp, p1Latex string
	var sibSRCount int
	_ = h.Pool.QueryRow(ctx, `SELECT figure_svg FROM mistakes WHERE id = 'mLinked'`).Scan(&mLinkedSvg)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id = 'mForkedNoQR'`).Scan(&mForkedKey)
	_ = h.Pool.QueryRow(ctx, `SELECT content_fingerprint FROM questions WHERE id = 'qMain'`).Scan(&fp)
	_ = h.Pool.QueryRow(ctx, `SELECT full_latex FROM papers WHERE id = 'p1'`).Scan(&p1Latex)
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spatial_regions WHERE target_id = 'pq2'`).Scan(&sibSRCount)
	if mLinkedSvg == nil || *mLinkedSvg != "<svg>keep</svg>" {
		t.Fatalf("stem recrop MUST preserve mistakes.figure_svg (R2 P1-2), got %v", mLinkedSvg)
	}
	if mForkedKey != sharedKey {
		t.Fatalf("mForkedNoQR MUST NOT be overwritten (R1 P1-2), got %s", mForkedKey)
	}
	if !strings.HasPrefix(fp, "sha256:") || !strings.Contains(p1Latex, "Main Q") {
		t.Fatalf("expected recomputed content_fingerprint and full_latex, fp=%q latex=%q", fp, p1Latex)
	}
	if sibSRCount != 0 {
		t.Fatalf("expected sibling paper p2 stale spatial_region pruned (R2 P1-4), got %d", sibSRCount)
	}

	// 2. Option A recrop (partId=pt-1) verifies QuestionPart preserves maxScore:0 and has NO figureMode (R2 P0-2)
	stPart, _ := doReq(t1, http.MethodPost, "/api/papers/p1/questions/pq1/options/A/recrop-figure",
		`{"page":1,"bbox":[500,500,800,700],"partId":"pt-1"}`)
	if stPart != 200 {
		t.Fatalf("part option recrop failed: %d", stPart)
	}
	var rawPartsDB []byte
	_ = h.Pool.QueryRow(ctx, `SELECT parts FROM questions WHERE id = 'qMain'`).Scan(&rawPartsDB)
	var partsCheck []map[string]any
	_ = json.Unmarshal(rawPartsDB, &partsCheck)
	if len(partsCheck) != 1 {
		t.Fatalf("unexpected parts JSON: %s", string(rawPartsDB))
	}
	if _, hasMax := partsCheck[0]["maxScore"]; !hasMax {
		t.Fatalf("QuestionPart MUST preserve maxScore:0 (R2 P0-2): %s", string(rawPartsDB))
	}
	if _, hasUnknown := partsCheck[0]["figureMode"]; hasUnknown {
		t.Fatalf("QuestionPart MUST NOT contain unknown figureMode (R2 P0-2): %s", string(rawPartsDB))
	}

	// 3. Option A + overlapping Option B -> B has overlap_warning; deleting A clears B back to verified! (R2 P1-5)
	if st, _ := doReq(t1, http.MethodPost, "/api/papers/p1/questions/pq1/options/A/recrop-figure",
		`{"page":1,"bbox":[100,500,350,700],"clearStemFigure":true}`); st != 200 {
		t.Fatalf("option A recrop failed: %d", st)
	}
	stOptB, rawOptB := doReq(t1, http.MethodPost, "/api/papers/p1/questions/pq1/options/B/recrop-figure",
		`{"page":1,"bbox":[150,500,400,700]}`)
	if stOptB != 200 {
		t.Fatalf("option B recrop failed: %d", stOptB)
	}
	var optBView PaperQuestionView
	_ = json.Unmarshal(rawOptB, &optBView)
	if optBView.QualityAudit == nil || optBView.QualityAudit.VerificationStatus != "overlap_warning" {
		t.Fatalf("expected overlap_warning for B, got %+v", optBView.QualityAudit)
	}
	// Delete option A -> sibling option B MUST automatically recover to verified!
	if st, _ := doReq(t1, http.MethodDelete, "/api/papers/p1/questions/pq1/options/A/figure", ""); st != 200 {
		t.Fatalf("delete option A failed: %d", st)
	}
	var bStatus, bNote string
	_ = h.Pool.QueryRow(ctx, `SELECT verification_status, verification_note FROM spatial_regions WHERE target_id = 'pq1' AND target_type = 'option_figure' AND sub_key = 'B'`).Scan(&bStatus, &bNote)
	if bStatus != "verified" || bNote != "" {
		t.Fatalf("expected option B overlap_warning to clear after deleting A, got status=%q note=%q", bStatus, bNote)
	}

	// 4. Pool recrop optimistic lock validates questions.updated_at (not pq.updated_at) (R1 P1-6)
	var qUpdatedAt time.Time
	_ = h.Pool.QueryRow(ctx, `SELECT updated_at FROM questions WHERE id = 'qMain'`).Scan(&qUpdatedAt)
	// Bump pq1.updated_at ONLY so it differs from qMain.updated_at
	mustExec(`UPDATE paper_questions SET updated_at = updated_at + interval '10 seconds' WHERE id = 'pq1'`)
	stPoolOK, _ := doReq(t1, http.MethodPost, "/api/questions/qMain/recrop-figure",
		`{"page":1,"bbox":[100,100,300,300],"paperId":"p1","expectedUpdatedAt":"`+assets.FormatTime(qUpdatedAt)+`"}`)
	if stPoolOK != 200 {
		t.Fatalf("pool recrop with matching questions.updated_at MUST succeed even when pq.updated_at drifted, got %d", stPoolOK)
	}
	stPool412, _ := doReq(t1, http.MethodPost, "/api/questions/qMain/recrop-figure",
		`{"page":1,"bbox":[100,100,300,300],"paperId":"p1","expectedUpdatedAt":"2020-01-01T00:00:00.000Z"}`)
	if stPool412 != http.StatusPreconditionFailed {
		t.Fatalf("pool recrop with stale expectedUpdatedAt MUST return 412, got %d", stPool412)
	}
}
