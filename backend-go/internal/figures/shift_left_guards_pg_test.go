package figures

import (
	"context"
	"crypto/md5" // #nosec G501 -- verifies PostgreSQL md5(figure_svg) parity
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestFiguresShiftLeftVectorReviewAndReadinessUnit(t *testing.T) {
	svg := `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>`
	sum := md5.Sum([]byte(svg)) // #nosec G401 -- non-cryptographic SVG review hash
	hash := hex.EncodeToString(sum[:])

	// Unreviewed AI SVG lifts incomplete -> candidate, never directly verified.
	gotPending := ResolvePoolStatusAfterFigureUpdate(FigureStatusInput{
		CurrentPoolStatus: "incomplete",
		StemLatex:         "如图，求圆的面积",
		AnswerSource:      "teacher",
		FigureKind:        "geometry",
		FigureSvg:         &svg,
		ReviewedSvgHash:   nil,
	})
	if gotPending != "candidate" {
		t.Fatalf("unreviewed SVG must stay candidate, got %q", gotPending)
	}

	// Once reviewed_svg_hash matches md5(figure_svg), teacher-confirmed clean question promotes to verified.
	gotReviewed := ResolvePoolStatusAfterFigureUpdate(FigureStatusInput{
		CurrentPoolStatus: "candidate",
		StemLatex:         "如图，求圆的面积",
		AnswerSource:      "teacher",
		FigureKind:        "geometry",
		FigureSvg:         &svg,
		ReviewedSvgHash:   &hash,
	})
	if gotReviewed != "verified" {
		t.Fatalf("reviewed SVG with teacher answer must promote to verified, got %q", gotReviewed)
	}

	// Readiness incorporates PendingVectorReview into CanVerify & CanAssemble.
	rPending := ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:   "candidate",
		AnswerSource: "teacher",
		StemLatex:    "如图，求圆的面积",
		FigureKind:   "geometry",
		FigureSvg:    svg,
	})
	if rPending.CanVerify || rPending.CanAssemble {
		t.Fatalf("pending vector review must block CanVerify & CanAssemble: %+v", rPending)
	}
	rClean := ComputeQuestionReadiness(domainpolicy.QuestionReadinessInput{
		PoolStatus:      "verified",
		AnswerSource:    "teacher",
		StemLatex:       "如图，求圆的面积",
		FigureKind:      "geometry",
		FigureSvg:       svg,
		ReviewedSvgHash: &hash,
	})
	if !rClean.CanVerify || !rClean.CanAssemble || !rClean.CanConfirmAnswer || len(rClean.Blockers) != 0 {
		t.Fatalf("reviewed verified question must be fully ready: %+v", rClean)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestFiguresTerminal409VectorGateAndMistakeSyncPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t1 := assets.Actor{ID: "u-figsl-t1", Username: "figsl_t1", Role: "teacher"}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES
		($1, 'figsl_t1', 'teacher', 'h', '{}'::jsonb, now()),
		('s-vis', 'figsl_svis', 'student', 'h', '{}'::jsonb, now()),
		('s-hid', 'figsl_shid', 'student', 'h', '{}'::jsonb, now()),
		('s-left', 'figsl_sleft', 'student', 'h', '{}'::jsonb, now()),
		('s-unret', 'figsl_sunret', 'student', 'h', '{}'::jsonb, now())`, t1.ID)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c-sl', $1, '配图班', '112233', now())`, t1.ID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES
		('mem-vis', 'c-sl', 's-vis', now()),
		('mem-hid', 'c-sl', 's-hid', now()),
		('mem-unret', 'c-sl', 's-unret', now())`)

	for _, pid := range []string{"p-off-pub", "p-on-ret", "p-vec"} {
		key := "papers/" + pid + "/pages/page-1-full.jpg"
		_ = store.Put(ctx, key, makeWhiteJPEG(t, 400, 600, false))
		mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, source_kind, created_at, updated_at)
			VALUES ($1, $2, $1, '数学', '[]'::jsonb, 1, 'done', 'library', now(), now())`, pid, t1.ID)
		mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key)
			VALUES ($1, 'paper', $2, $2, 1, 400, 600, $3, $3)`, DocumentPageIDFor("paper", pid, pid, 1), pid, key)
	}

	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, stem_latex, analysis_latex, answer_source, figure_kind, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q-off', $1, 'verified', '物理', 'choice', '实验装置题干', '标准解析', 'teacher', 'illustration', 'questions/q-off/figures/orig.jpg', 'image', now(), now()),
		('q-on',  $1, 'verified', '物理', 'choice', '在线实验题干', '标准解析', 'teacher', 'illustration', 'questions/q-on/figures/orig.jpg', 'image', now(), now()),
		('q-vec', $1, 'candidate', '数学', 'choice', '如图，在直角三角形中', 'AI解析', 'ai_generated', 'geometry', NULL, 'svg', now(), now())`, t1.ID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, source_page, no, max_score, created_at, updated_at) VALUES
		('pq-off', 'p-off-pub', 'q-off', $1, 0, 1, '1', 5, now(), now()),
		('pq-on',  'p-on-ret',  'q-on',  $1, 0, 1, '1', 5, now(), now()),
		('pq-vec', 'p-vec',     'q-vec', $1, 0, 1, '1', 5, now(), now())`, t1.ID)

	// Offline published batches: b-off-vis (show_answers=true) and b-off-hid (show_answers=false)
	mustExec(`INSERT INTO batches (id, owner_id, class_id, paper_id, title, published, show_answers, created_at) VALUES
		('b-off-vis', $1, 'c-sl', 'p-off-pub', '离线公开', true, true, now()),
		('b-off-hid', $1, 'c-sl', 'p-off-pub', '离线隐藏', true, false, now()),
		('b-on-ret',  $1, 'c-sl', 'p-on-ret',  '在线已还', false, true, now())`, t1.ID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at)
		VALUES ('a-on-ret', $1, 'c-sl', 'b-on-ret', '在线作业', 'open', now(), now())`, t1.ID)

	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES
		('sub-vis',   'b-off-vis', 's-vis',   'v', '[]'::jsonb, 'done', now(), now()),
		('sub-hid',   'b-off-hid', 's-hid',   'h', '[]'::jsonb, 'done', now(), now()),
		('sub-left',  'b-off-vis', 's-left',  'l', '[]'::jsonb, 'done', now(), now()),
		('sub-onret', 'b-on-ret',  's-vis',   'r', '[]'::jsonb, 'done', now(), now()),
		('sub-unret', 'b-on-ret',  's-unret', 'u', '[]'::jsonb, 'done', now(), now())`)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES
		('as-ret',   'a-on-ret', 's-vis',   'sub-onret', 'returned', now(), now(), now()),
		('as-unret', 'a-on-ret', 's-unret', 'sub-unret', 'graded',   now(), NULL,  now())`)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		('qr-vis',   'sub-vis',   'pq-off', 'pq-off', 'q-off', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qr-hid',   'sub-hid',   'pq-off', 'pq-off', 'q-off', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qr-left',  'sub-left',  'pq-off', 'pq-off', 'q-off', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qr-onret', 'sub-onret', 'pq-on',  'pq-on',  'q-on',  0, '1', 'wrong', 0, 5, 'ok', now()),
		('qr-unret', 'sub-unret', 'pq-on',  'pq-on',  'q-on',  0, '1', 'wrong', 0, 5, 'ok', now())`)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('m-vis',   's-vis',   'qr-vis',   'pq-off', 'q-off', 'm1', 't', 'old-vis.jpg',   'image', now(), now()),
		('m-hid',   's-hid',   'qr-hid',   'pq-off', 'q-off', 'm2', 't', 'old-hid.jpg',   'image', now(), now()),
		('m-left',  's-left',  'qr-left',  'pq-off', 'q-off', 'm3', 't', 'old-left.jpg',  'image', now(), now()),
		('m-onret', 's-vis',   'qr-onret', 'pq-on',  'q-on',  'm4', 't', 'old-onret.jpg', 'image', now(), now()),
		('m-unret', 's-unret', 'qr-unret', 'pq-on',  'q-on',  'm5', 't', 'old-unret.jpg', 'image', now(), now())`)

	var cropCalls atomic.Int32
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cropCalls.Add(1)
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
		t.Fatal(err)
	}
	svc, err := NewService(Deps{
		Pool: h.Pool, Store: store, PyTools: pyClient,
		Auth:    func(*http.Request) (assets.Actor, error) { return t1, nil },
		DataDir: dataDir, WorkDir: workDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	doReq := func(method, path, body string) (int, []byte) {
		t.Helper()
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
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, b
	}

	// 1. Top-level VectorOnly stem & option recrop MUST fail fast with 409 BEFORE calling py-tools crop!
	if st, _ := doReq(http.MethodPost, "/api/papers/p-vec/questions/pq-vec/recrop-figure", `{"page":1,"bbox":[100,100,400,400]}`); st != http.StatusConflict {
		t.Fatalf("VectorOnly stem recrop want 409, got %d", st)
	}
	if st, _ := doReq(http.MethodPost, "/api/papers/p-vec/questions/pq-vec/options/A/recrop-figure", `{"page":1,"bbox":[100,100,400,400]}`); st != http.StatusConflict {
		t.Fatalf("VectorOnly top-level option recrop want 409, got %d", st)
	}
	if cropCalls.Load() != 0 {
		t.Fatalf("VectorOnly recrop must fail fast before py-tools crop, got %d calls", cropCalls.Load())
	}

	// 2. Destructive figure mutations on terminal batches (offline published=true & online returned) MUST return 409!
	for _, tc := range []struct {
		name, method, path, body string
	}{
		{"offline_delete_stem", http.MethodDelete, "/api/papers/p-off-pub/questions/pq-off/figure", ""},
		{"offline_delete_opt", http.MethodDelete, "/api/papers/p-off-pub/questions/pq-off/options/A/figure", ""},
		{"offline_clear_stem_on_opt", http.MethodPost, "/api/papers/p-off-pub/questions/pq-off/options/A/recrop-figure", `{"page":1,"bbox":[100,100,400,400],"clearStemFigure":true}`},
		{"online_delete_stem", http.MethodDelete, "/api/papers/p-on-ret/questions/pq-on/figure", ""},
		{"online_delete_opt", http.MethodDelete, "/api/papers/p-on-ret/questions/pq-on/options/A/figure", ""},
		{"online_clear_stem_on_opt", http.MethodPost, "/api/papers/p-on-ret/questions/pq-on/options/A/recrop-figure", `{"page":1,"bbox":[100,100,400,400],"clearStemFigure":true}`},
	} {
		if st, body := doReq(tc.method, tc.path, tc.body); st != http.StatusConflict {
			t.Fatalf("%s: want 409 Conflict, got %d %s", tc.name, st, string(body))
		}
	}

	// 3. Non-destructive illustration recrop syncs via mistakesync:
	//    updates m-vis (show_answers=true), scrubs m-hid (show_answers=false -> NULL), ignores m-left (withdrawn)!
	stOff, rawOff := doReq(http.MethodPost, "/api/papers/p-off-pub/questions/pq-off/recrop-figure", `{"page":1,"bbox":[100,100,400,400]}`)
	if stOff != http.StatusOK {
		t.Fatalf("illustration recrop on offline published batch failed: %d %s", stOff, string(rawOff))
	}
	var viewOff PaperQuestionView
	if err := json.Unmarshal(rawOff, &viewOff); err != nil {
		t.Fatal(err)
	}
	if viewOff.SourcePage == nil || *viewOff.SourcePage != 1 || viewOff.Readiness == nil || !viewOff.Readiness.CanAssemble {
		t.Fatalf("expected sourcePage=1 and ready readiness on PaperQuestionView, got %+v", viewOff)
	}
	var visKey, hidKey, leftKey *string
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id='m-vis'`).Scan(&visKey)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id='m-hid'`).Scan(&hidKey)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id='m-left'`).Scan(&leftKey)
	if derefTrim(visKey) != derefTrim(viewOff.FigureImageKey) {
		t.Fatalf("m-vis should receive new recrop key %q, got %q", derefTrim(viewOff.FigureImageKey), derefTrim(visKey))
	}
	if hidKey != nil {
		t.Fatalf("m-hid (show_answers=false) must scrub figure_image_key to NULL, got %q", *hidKey)
	}
	if derefTrim(leftKey) != "old-left.jpg" {
		t.Fatalf("m-left (withdrawn student) must stay untouched, got %q", derefTrim(leftKey))
	}

	// Online returned recrop updates m-onret while leaving m-unret untouched.
	stOn, rawOn := doReq(http.MethodPost, "/api/papers/p-on-ret/questions/pq-on/recrop-figure", `{"page":1,"bbox":[100,100,400,400]}`)
	if stOn != http.StatusOK {
		t.Fatalf("illustration recrop on online returned batch failed: %d %s", stOn, string(rawOn))
	}
	var viewOn PaperQuestionView
	_ = json.Unmarshal(rawOn, &viewOn)
	var onRetKey, unretKey *string
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id='m-onret'`).Scan(&onRetKey)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE id='m-unret'`).Scan(&unretKey)
	if derefTrim(onRetKey) != derefTrim(viewOn.FigureImageKey) {
		t.Fatalf("m-onret should receive new recrop key, got %q", derefTrim(onRetKey))
	}
	if derefTrim(unretKey) != "old-unret.jpg" {
		t.Fatalf("m-unret (unreturned) must stay untouched, got %q", derefTrim(unretKey))
	}
}
