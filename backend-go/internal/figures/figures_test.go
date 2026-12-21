package figures

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func makeWhiteJPEG(t *testing.T, w, h int, borderInk bool) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{255, 255, 255, 255})
		}
	}
	if borderInk {
		for y := 0; y < h; y++ {
			for x := w - 4; x < w; x++ {
				img.Set(x, y, color.RGBA{10, 10, 10, 255})
			}
		}
	} else {
		for y := h / 3; y < 2*h/3; y++ {
			for x := w / 3; x < 2*w/3; x++ {
				img.Set(x, y, color.RGBA{30, 30, 30, 255})
			}
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 92}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return buf.Bytes()
}

func TestFiguresAuthz_ThreeRoles_WithdrawnBatch_ForkVariant_And_AntiLeak(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	t1 := httpx.Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	t2 := httpx.Actor{ID: "u-t2", Username: "teacher2", Role: "teacher"}
	admin := httpx.Actor{ID: "u-admin", Username: "admin1", Role: "admin"}
	stu := httpx.Actor{ID: "u-stu", Username: "student1", Role: "student"}

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	for _, u := range []httpx.Actor{t1, t2, admin, stu} {
		mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1, $2, $3, 'hash', '{}'::jsonb, now())`, u.ID, u.Username, u.Role)
	}

	// Distinct recognizable image payloads so we can verify exact bytes returned (anti-leak!)
	poolBytes := makeWhiteJPEG(t, 40, 40, false)
	slotBBytes := makeWhiteJPEG(t, 44, 44, false)
	withdrawnSecretBytes := makeWhiteJPEG(t, 52, 52, true)
	optABytes := makeWhiteJPEG(t, 36, 36, false)
	forkBytes := makeWhiteJPEG(t, 48, 48, false)

	poolKey := "questions/q1/figures/pool.jpg"
	slotBKey := "questions/q1/figures/slot-b.jpg"
	withdrawnKey := "questions/q1/figures/withdrawn-secret.jpg"
	optAKey := "questions/q1/figures/opt-A.jpg"
	forkKey := "questions/q-fork/figures/fork.jpg"
	origKey := "questions/q-orig/figures/orig.jpg"

	_ = store.Put(ctx, poolKey, poolBytes)
	_ = store.Put(ctx, slotBKey, slotBBytes)
	_ = store.Put(ctx, withdrawnKey, withdrawnSecretBytes)
	_ = store.Put(ctx, optAKey, optABytes)
	_ = store.Put(ctx, forkKey, forkBytes)
	_ = store.Put(ctx, origKey, poolBytes)

	optJSON, _ := json.Marshal([]StructuredOption{
		{Key: "A", ContentLatex: "optA", FigureImageKey: &optAKey},
		{Key: "B", ContentLatex: "optB"},
	})

	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c1', $1, 'C1', '654321', now())`, t1.ID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem1', 'c1', $1, now())`, stu.ID)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, created_at, updated_at) VALUES ('pA', $1, 'Paper A', 'math', '[]'::jsonb, 1, 'done', now(), now()), ('pB', $1, 'Paper B', 'math', '[]'::jsonb, 1, 'done', now(), now())`, t1.ID)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, structured_options, figure_image_key, figure_mode, created_at, updated_at) VALUES ('q1', $1, 'math', 'choice', 'Stem 1', $2::jsonb, $3, 'image', now(), now())`, t1.ID, string(optJSON), poolKey)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES ('q-orig', $1, 'math', 'written', 'Orig', $2, 'image', now(), now()), ('q-fork', $1, 'math', 'written', 'Fork', $3, 'image', now(), now())`, t1.ID, origKey, forkKey)

	mustExec(`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, stem_latex, structured_options, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('pqA', 'pA', $1, 'q1', 0, '1', 'choice', 'Stem 1', $2::jsonb, $3, 'image', now(), now()),
		('pqB', 'pB', $1, 'q1', 0, '1', 'choice', 'Stem 1', $2::jsonb, $4, 'image', now(), now()),
		('pqFork', 'pB', $1, 'q-fork', 1, '2', 'written', 'Fork', '[]'::jsonb, $5, 'image', now(), now())`,
		t1.ID, string(optJSON), withdrawnKey, slotBKey, forkKey)

	// Batch A: online assignment, published=true initially, returned=true
	// Batch B: offline published=true
	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, class_id, published, created_at) VALUES ('bA', $1, 'pA', 'BA', 'c1', true, now()), ('bB', $1, 'pB', 'BB', 'c1', true, now())`, t1.ID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at) VALUES ('asgnA', $1, 'c1', 'bA', 'HWA', now(), now())`, t1.ID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ('subA', 'bA', $1, 'S1', '[]'::jsonb, 'done', now(), now()), ('subB', 'bB', $1, 'S1', '[]'::jsonb, 'done', now(), now())`, stu.ID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES ('asubA', 'asgnA', $1, 'subA', 'returned', now(), now())`, stu.ID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		('qrA', 'subA', 'pqA', 'q1', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qrB', 'subB', 'pqB', 'q1', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qrFork', 'subB', 'pqFork', 'q-fork', 1, '2', 'correct', 5, 5, 'ok', now())`)

	// Student mistakes:
	// mOnlyA: only linked to qrA (online Batch A), figure_image_key = withdrawnKey
	// mMerged: current = qrA (withdrawn later), history = ['qrB'] (still visible), figure_image_key = withdrawnKey
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_image_key, figure_mode, history_result_ids, created_at, updated_at) VALUES
		('mOnlyA', $1, 'qrA', 'pqA', 'q1', 'M1', 'S', $2, 'image', '[]'::jsonb, now(), now()),
		('mMerged', $1, NULL, 'pqA', 'q1', 'M2', 'S', $2, 'image', '["qrB","qrA"]'::jsonb, now(), now())`,
		stu.ID, withdrawnKey)

	var actor httpx.Actor
	svc, err := NewService(Deps{
		Pool:  h.Pool,
		Store: store,
		Auth:  func(r *http.Request) (httpx.Actor, error) { return actor, nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	doGet := func(a httpx.Actor, path string, inm string) (int, []byte, http.Header) {
		actor = a
		req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
		if inm != "" {
			req.Header.Set("If-None-Match", inm)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, b, resp.Header
	}

	// 1. Three-role checks on /questions/q1/figure & /questions/q1/options/A/figure
	st, body, hdr := doGet(t1, "/api/questions/q1/figure", "")
	if st != 200 || !bytes.Equal(body, poolBytes) || hdr.Get("Vary") != "Cookie" || hdr.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("teacher owner read failed: status=%d hdr=%v", st, hdr)
	}
	if st304, _, _ := doGet(t1, "/api/questions/q1/figure", hdr.Get("ETag")); st304 != 304 {
		t.Fatalf("expected 304 on ETag match, got %d", st304)
	}
	if st, _, _ := doGet(t2, "/api/questions/q1/figure", ""); st != 403 {
		t.Fatalf("other teacher must get 403, got %d", st)
	}
	if st, _, _ := doGet(admin, "/api/questions/q1/figure", ""); st != 200 {
		t.Fatalf("admin must get 200, got %d", st)
	}
	if st, body, _ := doGet(stu, "/api/questions/q1/options/A/figure", ""); st != 200 || !bytes.Equal(body, optABytes) {
		t.Fatalf("student option A read failed: status=%d", st)
	}

	// 2. Fork variant isolation: student can read q-fork (200) but NOT un-assigned q-orig (403)
	if st, body, _ := doGet(stu, "/api/questions/q-fork/figure", ""); st != 200 || !bytes.Equal(body, forkBytes) {
		t.Fatalf("student fork variant should be 200, got %d", st)
	}
	if st, _, _ := doGet(stu, "/api/questions/q-orig/figure", ""); st != 403 {
		t.Fatalf("student un-assigned orig question should be 403, got %d", st)
	}

	// 3. Before withdrawing Batch A: student can read pqA figure & option A
	if st, _, _ := doGet(stu, "/api/papers/pA/questions/pqA/figure", ""); st != 200 {
		t.Fatalf("student returned pqA figure expected 200, got %d", st)
	}

	// 4. Teacher withdraws Batch A (unreturns assignment submission & unpublishes bA)
	mustExec(`UPDATE batches SET published = false WHERE id = 'bA'`)
	mustExec(`UPDATE assignment_submissions SET state = 'submitted' WHERE id = 'asubA'`)

	// Slot-scoped pqA routes MUST return 403 immediately (even though q1 is still visible on pB!)
	if st, _, _ := doGet(stu, "/api/papers/pA/questions/pqA/figure", ""); st != 403 {
		t.Fatalf("withdrawn pqA figure MUST return 403, got %d", st)
	}
	if st, _, _ := doGet(stu, "/api/papers/pA/questions/pqA/options/A/figure", ""); st != 403 {
		t.Fatalf("withdrawn pqA option A MUST return 403, got %d", st)
	}

	// Cross-batch mistake anti-leak (PR #86 M0-B R1 P1-3):
	// mOnlyA: Batch A withdrawn, q1 still visible via Batch B -> MUST return poolBytes, NEVER withdrawnSecretBytes!
	stA, bodyA, _ := doGet(stu, "/api/student/mistakes/mOnlyA/figure", "")
	if stA != 200 || !bytes.Equal(bodyA, poolBytes) || bytes.Equal(bodyA, withdrawnSecretBytes) {
		t.Fatalf("mOnlyA must return authoritative pool figure (not withdrawn secret): status=%d len=%d", stA, len(bodyA))
	}

	// mMerged: current Batch A withdrawn, fallback to visible history Batch B -> MUST return slotBBytes, NEVER withdrawnSecretBytes!
	stM, bodyM, _ := doGet(stu, "/api/student/mistakes/mMerged/figure", "")
	if stM != 200 || !bytes.Equal(bodyM, slotBBytes) || bytes.Equal(bodyM, withdrawnSecretBytes) {
		t.Fatalf("mMerged must return Batch B slot figure (not withdrawn secret): status=%d len=%d", stM, len(bodyM))
	}

	// Now withdraw Batch B too -> ALL student mistake & question figure endpoints MUST return 403!
	mustExec(`UPDATE batches SET published = false WHERE id = 'bB'`)
	for _, path := range []string{
		"/api/questions/q1/figure",
		"/api/questions/q1/options/A/figure",
		"/api/student/mistakes/mOnlyA/figure",
		"/api/student/mistakes/mMerged/figure",
	} {
		if st, _, _ := doGet(stu, path, ""); st != 403 {
			t.Fatalf("after withdrawing all batches, %s MUST return 403, got %d", path, st)
		}
	}
}

func TestFiguresRecropClearSync_OptimisticLock_RefCount_And_SpatialProvenance(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	t1 := httpx.Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	stu := httpx.Actor{ID: "u-stu", Username: "student1", Role: "student"}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1, 'teacher1', 'teacher', 'h', '{}'::jsonb, now()), ($2, 'student1', 'student', 'h', '{}'::jsonb, now())`, t1.ID, stu.ID)

	// Shared figure key (also referenced by unrelated question qOther -> MUST NOT be deleted!)
	// Exclusive orphan key (only referenced by qMain/pq1/pq2 -> MUST be deleted after recrop!)
	sharedKey := "questions/shared/figures/shared.jpg"
	orphanOptKey := "questions/qMain/figures/orphan-opt-A.jpg"
	page1Key := "papers/p1/pages/page-1-full.jpg"
	pageImg := makeWhiteJPEG(t, 400, 600, false)
	_ = store.Put(ctx, page1Key, pageImg)
	_ = store.Put(ctx, sharedKey, makeWhiteJPEG(t, 40, 40, false))
	_ = store.Put(ctx, orphanOptKey, makeWhiteJPEG(t, 40, 40, false))

	structOpts, _ := json.Marshal([]StructuredOption{
		{Key: "A", ContentLatex: "A", FigureImageKey: &orphanOptKey},
		{Key: "B", ContentLatex: "B"},
	})
	partsJSON, _ := json.Marshal([]QuestionPart{
		{
			ID: "pt-1", Kind: "choice", StemLatex: "Sub 1", OptionLayout: "in_stem_figure",
			StructuredOptions: []StructuredOption{{Key: "A", ContentLatex: ""}},
		},
		{
			ID: "pt-2", Kind: "choice", StemLatex: "Sub 2", OptionLayout: "grid-2",
			StructuredOptions: []StructuredOption{{Key: "A", ContentLatex: ""}},
		},
	})

	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, created_at, updated_at) VALUES ('p1', $1, 'P1', 'math', '[]'::jsonb, 2, 'done', now(), now()), ('p2', $1, 'P2', 'math', '[]'::jsonb, 1, 'done', now(), now())`, t1.ID)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, structured_options, option_layout, parts, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('qMain', $1, 'math', 'choice', 'Main Q', $2::jsonb, 'in_stem_figure', $3::jsonb, $4, 'image', now(), now()),
		('qOther', $1, 'math', 'written', 'Other Q', '[]'::jsonb, 'auto', '[]'::jsonb, $4, 'image', now(), now()),
		('qForked', $1, 'math', 'choice', 'Forked Q', '[]'::jsonb, 'auto', '[]'::jsonb, $4, 'image', now(), now())`,
		t1.ID, string(structOpts), string(partsJSON), sharedKey)

	mustExec(`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, stem_latex, structured_options, option_layout, parts, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('pq1', 'p1', $1, 'qMain', 0, '1', 'choice', 'Main Q', $2::jsonb, 'in_stem_figure', $3::jsonb, $4, 'image', now(), now()),
		('pq2', 'p2', $1, 'qMain', 0, '1', 'choice', 'Main Q', $2::jsonb, 'in_stem_figure', $3::jsonb, $4, 'image', now(), now())`,
		t1.ID, string(structOpts), string(partsJSON), sharedKey)

	// Linked mistakes: mLinked (belongs to qMain -> synced), mForked (belongs to qForked via qr -> NOT clobbered!)
	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, published, created_at) VALUES ('b1', $1, 'p1', 'B1', true, now())`, t1.ID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ('s1', 'b1', $1, 'S1', '[]'::jsonb, 'done', now(), now())`, stu.ID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		('qrMain', 's1', 'pq1', 'qMain', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qrFork', 's1', 'pq1', 'qForked', 1, '2', 'wrong', 0, 5, 'ok', now())`)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('mLinked', $1, 'qrMain', 'pq1', 'qMain', 'M1', 'Main Q', $2, 'image', now(), now()),
		('mForked', $1, 'qrFork', 'pq1', 'qForked', 'M2', 'Forked Q', $2, 'image', now(), now())`,
		stu.ID, sharedKey)

	// Seed a legacy pool-question-keyed spatial_region on p1 to verify M0-B R2 P0-4 cleanup on recrop
	legacyDPID := DocumentPageIDFor("paper", "p1", "p1", 1)
	mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key) VALUES ($1, 'paper', 'p1', 'p1', 1, 400, 600, $2, $2)`, legacyDPID, page1Key)
	mustExec(`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, verification_status) VALUES ($1, $2, 'question_stem_figure', 'qMain', '', '[0,0,500,500]'::jsonb, 'page_mismatch_warning')`,
		SpatialRegionIDFor("question_stem_figure", "qMain", ""), legacyDPID)

	// Mock py-tools zero-copy /v2/image/crop-slice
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
			Operation:     req.Operation,
			OutputRelPath: req.OutputRelKey,
			Width:         120,
			Height:        120,
			Mime:          "image/jpeg",
			Bytes:         int64(len(cropBytes)),
		})
	}))
	defer pySrv.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}

	svc, err := NewService(Deps{
		Pool:    h.Pool,
		Store:   store,
		PyTools: pyClient,
		Auth:    func(r *http.Request) (httpx.Actor, error) { return t1, nil },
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

	doReq := func(method, path, body string) (int, []byte) {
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

	// 1. Stem figure recrop -> syncs questions, pq1, pq2, mLinked (NOT mForked!), cleans legacy spatial_region, keeps sharedKey!
	st, raw := doReq(http.MethodPost, "/api/papers/p1/questions/pq1/recrop-figure", `{"page":1,"bbox":[100,100,450,450]}`)
	if st != 200 {
		t.Fatalf("stem recrop failed: %d %s", st, string(raw))
	}
	if v2CropHits.Load() < 1 {
		t.Fatal("expected zero-copy /v2/image/crop-slice to be called")
	}
	var stemView PaperQuestionView
	_ = json.Unmarshal(raw, &stemView)
	if stemView.FigureImageKey == nil || *stemView.FigureImageKey == sharedKey || stemView.SpatialRegion == nil || stemView.SpatialRegion.VerificationStatus != "verified" {
		t.Fatalf("unexpected stem recrop response: %+v", stemView)
	}

	// Verify DB sync across questions, pq2, mLinked, and isolation of mForked
	var qMainKey, pq2Key, mLinkedKey, mForkedKey string
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM questions WHERE id = 'qMain'`).Scan(&qMainKey)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM paper_questions WHERE id = 'pq2'`).Scan(&pq2Key)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id = 'mLinked'`).Scan(&mLinkedKey)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id = 'mForked'`).Scan(&mForkedKey)
	if qMainKey != *stemView.FigureImageKey || pq2Key != *stemView.FigureImageKey || mLinkedKey != *stemView.FigureImageKey {
		t.Fatalf("sync mismatch: qMain=%s pq2=%s mLinked=%s want=%s", qMainKey, pq2Key, mLinkedKey, *stemView.FigureImageKey)
	}
	if mForkedKey != sharedKey {
		t.Fatalf("forked mistake must NOT be overwritten, got %s", mForkedKey)
	}

	// Shared key still referenced by qOther -> MUST remain on disk!
	if _, err := store.Get(ctx, sharedKey, 1024*1024); err != nil {
		t.Fatalf("sharedKey was wrongly deleted despite qOther reference: %v", err)
	}

	// Legacy pool-keyed spatial_region MUST be deleted
	var legacyCnt int
	_ = h.Pool.QueryRow(ctx, `SELECT count(*) FROM spatial_regions WHERE target_id = 'qMain'`).Scan(&legacyCnt)
	if legacyCnt != 0 {
		t.Fatalf("expected legacy target_id='qMain' spatial_region deleted, got %d", legacyCnt)
	}

	// 2. Optimistic lock 412 with stale expectedUpdatedAt
	st412, _ := doReq(http.MethodPost, "/api/papers/p1/questions/pq1/recrop-figure", `{"page":1,"bbox":[120,120,400,400],"expectedUpdatedAt":"2020-01-01T00:00:00.000Z"}`)
	if st412 != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 for stale expectedUpdatedAt, got %d", st412)
	}

	// 3. Option A recrop with clearStemFigure=true -> in_stem_figure -> grid-2, orphanOptKey deleted from storage, stem cleared!
	stOptA, rawOptA := doReq(http.MethodPost, "/api/papers/p1/questions/pq1/options/A/recrop-figure",
		`{"page":1,"bbox":[100,500,350,700],"clearStemFigure":true,"expectedUpdatedAt":"`+stemView.UpdatedAt+`"}`)
	if stOptA != 200 {
		t.Fatalf("option A recrop failed: %d %s", stOptA, string(rawOptA))
	}
	var optAView PaperQuestionView
	_ = json.Unmarshal(rawOptA, &optAView)
	if optAView.OptionLayout != "grid-2" || optAView.FigureImageKey != nil {
		t.Fatalf("expected optionLayout=grid-2 and cleared stem figure, got layout=%s fig=%v", optAView.OptionLayout, optAView.FigureImageKey)
	}
	// Exclusive orphanOptKey had 0 references left -> MUST be deleted from storage!
	if _, err := store.Get(ctx, orphanOptKey, 1024*1024); err == nil {
		t.Fatal("expected unreferenced orphanOptKey to be deleted from storage")
	}

	// 4. Overlapping Option B recrop -> MUST trigger overlap_warning!
	stOptB, rawOptB := doReq(http.MethodPost, "/api/papers/p1/questions/pq1/options/B/recrop-figure",
		`{"page":1,"bbox":[150,500,400,700]}`)
	if stOptB != 200 {
		t.Fatalf("option B recrop failed: %d %s", stOptB, string(rawOptB))
	}
	var optBView PaperQuestionView
	_ = json.Unmarshal(rawOptB, &optBView)
	if optBView.QualityAudit == nil || optBView.QualityAudit.VerificationStatus != "overlap_warning" {
		t.Fatalf("expected overlap_warning for overlapping option B, got %+v", optBView.QualityAudit)
	}

	// 5. Composite part option recrop (partId=pt-1, option A) + clear
	stPart, rawPart := doReq(http.MethodPost, "/api/papers/p1/questions/pq1/options/A/recrop-figure",
		`{"page":1,"bbox":[500,500,800,700],"partId":"pt-1"}`)
	if stPart != 200 {
		t.Fatalf("part option recrop failed: %d %s", stPart, string(rawPart))
	}
	var partView PaperQuestionView
	_ = json.Unmarshal(rawPart, &partView)
	if partView.SpatialRegion == nil || partView.SpatialRegion.TargetType != "part_option_figure" || partView.SpatialRegion.SubKey != "pt-1:A" {
		t.Fatalf("unexpected part option spatial region: %+v", partView.SpatialRegion)
	}

	// 6. Query spatial provenance endpoints -> returns pages, regions, and warningCount >= 1
	stProv, rawProv := doReq(http.MethodGet, "/api/papers/p1/questions/pq1/spatial-provenance", "")
	if stProv != 200 {
		t.Fatalf("spatial-provenance failed: %d %s", stProv, string(rawProv))
	}
	var prov struct {
		Regions      []SpatialRegionView `json:"regions"`
		WarningCount int                 `json:"warningCount"`
	}
	_ = json.Unmarshal(rawProv, &prov)
	if len(prov.Regions) != 3 || prov.WarningCount != 1 {
		t.Fatalf("expected 3 spatial regions (opt A, opt B overlap, pt-1:A) and 1 warning, got len=%d warn=%d", len(prov.Regions), prov.WarningCount)
	}

	// 7. Clear part option A -> deletes part_option_figure spatial_region & deletes orphan blob
	partKey := *partView.SpatialRegion.CropImageKey
	stDelPart, _ := doReq(http.MethodDelete, "/api/papers/p1/questions/pq1/options/A/figure?partId=pt-1", "")
	if stDelPart != 200 {
		t.Fatalf("delete part option failed: %d", stDelPart)
	}
	if _, err := store.Get(ctx, partKey, 1024*1024); err == nil {
		t.Fatal("expected deleted part option image blob to be removed from storage")
	}

	// 8. Pool question recrop endpoint POST /api/questions/qMain/recrop-figure
	stPool, rawPool := doReq(http.MethodPost, "/api/questions/qMain/recrop-figure", `{"page":1,"bbox":[100,100,300,300],"paperId":"p1"}`)
	if stPool != 200 {
		t.Fatalf("pool recrop failed: %d %s", stPool, string(rawPool))
	}
	var poolView PaperQuestionView
	_ = json.Unmarshal(rawPool, &poolView)
	if poolView.FigureImageKey == nil || poolView.SpatialRegion == nil {
		t.Fatalf("expected pool recrop to update figure and spatial region: %+v", poolView)
	}

	// 9. GET /api/papers/p1/spatial-regions returns pages + regions
	stAll, rawAll := doReq(http.MethodGet, "/api/papers/p1/spatial-regions", "")
	if stAll != 200 {
		t.Fatalf("paper spatial-regions failed: %d %s", stAll, string(rawAll))
	}
	var allResp struct {
		Pages   []DocumentPageView  `json:"pages"`
		Regions []SpatialRegionView `json:"regions"`
	}
	_ = json.Unmarshal(rawAll, &allResp)
	if len(allResp.Pages) != 1 || len(allResp.Regions) != 3 {
		t.Fatalf("expected 1 page and 3 regions, got pages=%d regions=%d", len(allResp.Pages), len(allResp.Regions))
	}
}
