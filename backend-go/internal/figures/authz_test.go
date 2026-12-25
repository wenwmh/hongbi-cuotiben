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
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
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

func TestFiguresAuthz_ThreeRoles_WithdrawnBatch_ForkVariant_And_MatchingSlot(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	t1 := assets.Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	t2 := assets.Actor{ID: "u-t2", Username: "teacher2", Role: "teacher"}
	admin := assets.Actor{ID: "u-admin", Username: "admin1", Role: "admin"}
	stu := assets.Actor{ID: "u-stu", Username: "student1", Role: "student"}

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	for _, u := range []assets.Actor{t1, t2, admin, stu} {
		mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1, $2, $3, 'hash', '{}'::jsonb, now())`, u.ID, u.Username, u.Role)
	}

	poolBytes := makeWhiteJPEG(t, 40, 40, false)
	slotBBytes := makeWhiteJPEG(t, 44, 44, false)
	withdrawnSecretBytes := makeWhiteJPEG(t, 52, 52, true)
	optABytes := makeWhiteJPEG(t, 36, 36, false)
	forkBytes := makeWhiteJPEG(t, 48, 48, false)
	origBytes := makeWhiteJPEG(t, 56, 56, false)
	reboundBytes := makeWhiteJPEG(t, 60, 60, false)

	poolKey := "questions/q1/figures/pool.jpg"
	slotBKey := "questions/q1/figures/slot-b.jpg"
	withdrawnKey := "questions/q1/figures/withdrawn-secret.jpg"
	optAKey := "questions/q1/figures/opt-A.jpg"
	forkKey := "questions/q-fork/figures/fork.jpg"
	origKey := "questions/q-orig/figures/orig.jpg"
	reboundKey := "questions/q-rebound/figures/rebound.jpg"

	for k, b := range map[string][]byte{
		poolKey: poolBytes, slotBKey: slotBBytes, withdrawnKey: withdrawnSecretBytes,
		optAKey: optABytes, forkKey: forkBytes, origKey: origBytes, reboundKey: reboundBytes,
	} {
		_ = store.Put(ctx, k, b)
	}

	optJSON, _ := json.Marshal([]StructuredOption{
		{Key: "A", ContentLatex: "optA", FigureImageKey: &optAKey},
		{Key: "B", ContentLatex: "optB"},
	})

	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c1', $1, 'C1', '654321', now())`, t1.ID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem1', 'c1', $1, now())`, stu.ID)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, created_at, updated_at) VALUES
		('pA', $1, 'Paper A', 'math', '[]'::jsonb, 1, 'done', now(), now()),
		('pB', $1, 'Paper B', 'math', '[]'::jsonb, 1, 'done', now(), now()),
		('pZero', $1, 'Paper Zero', 'math', '[]'::jsonb, 0, 'done', now(), now())`, t1.ID)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, structured_options, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q1', $1, 'math', 'choice', 'Stem 1', $2::jsonb, $3, 'image', now(), now())`, t1.ID, string(optJSON), poolKey)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q-orig', $1, 'math', 'written', 'Orig', $2, 'image', now(), now()),
		('q-fork', $1, 'math', 'written', 'Fork', $3, 'image', now(), now()),
		('q-rebound', $1, 'math', 'written', 'Rebound', $4, 'image', now(), now()),
		('q-unlinked', $1, 'math', 'written', 'Unlinked', NULL, 'auto', now(), now())`, t1.ID, origKey, forkKey, reboundKey)

	// pqRebound was rebound from q-orig -> q-rebound!
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pqA', 'pA', 'q1', $1, 0, '1', 5, now(), now()),
		('pqB', 'pB', 'q1', $1, 0, '1', 5, now(), now()),
		('pqFork', 'pB', 'q-fork', $1, 1, '2', 5, now(), now()),
		('pqRebound', 'pB', 'q-rebound', $1, 2, '3', 5, now(), now())`, t1.ID)

	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, class_id, published, created_at) VALUES ('bA', $1, 'pA', 'BA', 'c1', true, now()), ('bB', $1, 'pB', 'BB', 'c1', true, now())`, t1.ID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at) VALUES ('asgnA', $1, 'c1', 'bA', 'HWA', now(), now())`, t1.ID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ('subA', 'bA', $1, 'S1', '[]'::jsonb, 'done', now(), now()), ('subB', 'bB', $1, 'S1', '[]'::jsonb, 'done', now(), now())`, stu.ID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES ('asubA', 'asgnA', $1, 'subA', 'returned', now(), now())`, stu.ID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		('qrA', 'subA', 'pqA', 'q1', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qrB', 'subB', 'pqB', 'q1', 0, '1', 'wrong', 0, 5, 'ok', now()),
		('qrFork', 'subB', 'pqFork', 'q-fork', 1, '2', 'correct', 5, 5, 'ok', now()),
		('qrRebound', 'subB', 'pqRebound', 'q-orig', 2, '3', 'wrong', 0, 5, 'ok', now())`)

	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_image_key, figure_mode, history_result_ids, created_at, updated_at) VALUES
		('mOnlyA', $1, 'qrA', 'pqA', 'q1', 'M1', 'S', $2, 'image', '[]'::jsonb, now(), now()),
		('mMerged', $1, NULL, 'pqA', 'q1', 'M2', 'S', $2, 'image', '["qrB","qrA"]'::jsonb, now(), now()),
		('mRebound', $1, 'qrRebound', 'pqRebound', 'q-orig', 'M3', 'S', $3, 'image', '[]'::jsonb, now(), now()),
		('mTeacherConflict', $4, 'qrRebound', 'pqRebound', 'q-rebound', 'MT', 'S', $5, 'image', '[]'::jsonb, now(), now())`,
		stu.ID, withdrawnKey, origKey, t1.ID, reboundKey)

	var actor assets.Actor
	svc, err := NewService(Deps{
		Pool:  h.Pool,
		Store: store,
		Auth:  func(r *http.Request) (assets.Actor, error) { return actor, nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	doGet := func(a assets.Actor, path string, inm string) (int, []byte, http.Header) {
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

	// 2. Teacher-only routes reject student with 403 (R1 P2-2 / R2 P1-6)
	mustExec(`UPDATE questions SET parts = jsonb_build_array(jsonb_build_object('id','sub','figureImageKey',$1::text)) WHERE id='q1'`, optAKey)
	if st, body, _ := doGet(t1, "/api/papers/pA/questions/pqA/figure?partId=sub", ""); st != 200 || !bytes.Equal(body, optABytes) {
		t.Fatalf("part figure: %d %x", st, body)
	}
	if st, _, _ := doGet(t1, "/api/papers/pA/questions/pqA/figure?partId=missing", ""); st != 404 {
		t.Fatalf("unknown part must not fall back to main figure: %d", st)
	}
	if st, _, _ := doGet(stu, "/api/papers/pA/questions/pqA/figure?partId=sub", ""); st != 403 {
		t.Fatalf("teacher part figure accessible to student: %d", st)
	}
	if st, _, _ := doGet(stu, "/api/papers/pA/questions/pqA/figure", ""); st != 403 {
		t.Fatalf("teacher-only paper question figure MUST reject student with 403, got %d", st)
	}
	if st, _, _ := doGet(stu, "/api/mistakes/mOnlyA/figure", ""); st != 403 {
		t.Fatalf("teacher-only /api/mistakes/:id/figure MUST reject student with 403, got %d", st)
	}
	// Teacher /api/mistakes/:id/figure resolves historicalMistake fork conflict to origBytes (NOT reboundBytes!)
	if st, body, _ := doGet(t1, "/api/mistakes/mTeacherConflict/figure", ""); st != 200 || !bytes.Equal(body, origBytes) {
		t.Fatalf("teacher historicalMistake must resolve to origBytes (not rebound): status=%d len=%d", st, len(body))
	}

	// 3. Variant rebind SQL guard (R1 P0-3): student has qrRebound(question_id='q-orig') on rebound pqRebound(q-rebound) -> 403 on q-rebound!
	if st, _, _ := doGet(stu, "/api/questions/q-rebound/figure", ""); st != 403 {
		t.Fatalf("rebound q-rebound MUST be 403 for student, got %d", st)
	}
	// matchingSlot guard (R1 P0-3 / R2 P1-6): student reading mRebound MUST get origBytes, NEVER reboundBytes!
	if st, body, _ := doGet(stu, "/api/student/mistakes/mRebound/figure", ""); st != 200 || !bytes.Equal(body, origBytes) {
		t.Fatalf("mRebound matchingSlot must return origBytes (not reboundBytes): status=%d len=%d", st, len(body))
	}

	// 4. Withdraw Batch A -> slot option route 403, mOnlyA -> poolBytes, mMerged -> slotBBytes
	if st, _, _ := doGet(stu, "/api/papers/pA/questions/pqA/options/A/figure", ""); st != 200 {
		t.Fatalf("student returned pqA option A expected 200, got %d", st)
	}
	mustExec(`UPDATE batches SET published = false WHERE id = 'bA'`)
	mustExec(`UPDATE assignment_submissions SET state = 'submitted' WHERE id = 'asubA'`)

	if st, _, _ := doGet(stu, "/api/papers/pA/questions/pqA/options/A/figure", ""); st != 403 {
		t.Fatalf("withdrawn pqA option A MUST return 403, got %d", st)
	}
	if st, body, _ := doGet(stu, "/api/student/mistakes/mOnlyA/figure", ""); st != 200 || !bytes.Equal(body, poolBytes) {
		t.Fatalf("mOnlyA must return poolBytes, got status=%d", st)
	}
	if st, body, _ := doGet(stu, "/api/student/mistakes/mMerged/figure", ""); st != 200 || !bytes.Equal(body, poolBytes) {
		t.Fatalf("mMerged must return poolBytes (SSOT q1), got status=%d", st)
	}

	// 5. page_count = 0 returns 404 (R2 P2-1), unlinked spatial-provenance has full keys (R2 P2-2)
	if st, _, _ := doGet(t1, "/api/papers/pZero/pages/1", ""); st != 404 {
		t.Fatalf("expected 404 for page_count=0 paper, got %d", st)
	}
	stProv, rawProv, _ := doGet(t1, "/api/questions/q-unlinked/spatial-provenance", "")
	if stProv != 200 {
		t.Fatalf("expected 200 for unlinked spatial-provenance, got %d", stProv)
	}
	var provMap map[string]any
	_ = json.Unmarshal(rawProv, &provMap)
	if _, hasPID := provMap["paperId"]; !hasPID {
		t.Fatalf("expected paperId key in empty spatial-provenance: %s", string(rawProv))
	}
	if _, hasPQID := provMap["paperQuestionId"]; !hasPQID {
		t.Fatalf("expected paperQuestionId key in empty spatial-provenance: %s", string(rawProv))
	}
	if _, hasWC := provMap["warningCount"]; !hasWC {
		t.Fatalf("expected warningCount key in empty spatial-provenance: %s", string(rawProv))
	}
}
