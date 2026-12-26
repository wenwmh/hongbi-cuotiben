package figures

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestFiguresAuthz_WithdrawnStudent_OnlineVsMistakeVsOffline_PG16(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	teacher := assets.Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	stu := assets.Actor{ID: "stu-a", Username: "student_a", Role: "student"}
	for _, u := range []assets.Actor{teacher, stu} {
		if _, err := h.Pool.Exec(ctx,
			`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
			 VALUES ($1, $2, $3, 'hash', '{}'::jsonb, now())`,
			u.ID, u.Username, u.Role,
		); err != nil {
			t.Fatalf("seed user %s: %v", u.ID, err)
		}
	}

	const (
		plainStemKey   = "questions/q-plain/figures/stem.jpg"
		plainOptKey    = "questions/q-plain/figures/opt-A.jpg"
		mistakeStemKey = "questions/q-mistake/figures/stem.jpg"
		mistakeOptKey  = "questions/q-mistake/figures/opt-A.jpg"
		offlineStemKey = "questions/q-offline/figures/stem.jpg"
		offlineOptKey  = "questions/q-offline/figures/opt-A.jpg"
	)
	optsJSON := func(key string) string {
		raw, _ := json.Marshal([]StructuredOption{{Key: "A", ContentLatex: "optA", FigureImageKey: &key}})
		return string(raw)
	}

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c1', $1, 'Math', '123456', now())`, teacher.ID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem-a', 'c1', $1, now())`, stu.ID)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ('p1', $1, 'Paper 1', 'math', '[]'::jsonb, 0, 'done', 'library', now(), now())`, teacher.ID)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, structured_options, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q-plain', $1, 'math', 'choice', 'Plain', $2::jsonb, $3, 'image', now(), now()),
		('q-mistake', $1, 'math', 'choice', 'Mistake', $4::jsonb, $5, 'image', now(), now()),
		('q-offline', $1, 'math', 'choice', 'Offline', $6::jsonb, $7, 'image', now(), now())`,
		teacher.ID, optsJSON(plainOptKey), plainStemKey, optsJSON(mistakeOptKey), mistakeStemKey, optsJSON(offlineOptKey), offlineStemKey)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pq-plain', 'p1', 'q-plain', $1, 0, '1', 5, now(), now()),
		('pq-mistake', 'p1', 'q-mistake', $1, 1, '2', 5, now(), now()),
		('pq-offline', 'p1', 'q-offline', $1, 2, '3', 5, now(), now())`, teacher.ID)
	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, class_id, published, created_at) VALUES
		('b-online', $1, 'p1', 'Online', 'c1', true, now()),
		('b-offline', $1, 'p1', 'Offline', 'c1', true, now())`, teacher.ID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at)
		VALUES ('a1', $1, 'c1', 'b-online', 'HW', now(), now())`, teacher.ID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES
		('s-online', 'b-online', $1, 'student_a', '[]'::jsonb, 'done', now(), now()),
		('s-offline', 'b-offline', $1, 'student_a', '[]'::jsonb, 'done', now(), now())`, stu.ID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, updated_at)
		VALUES ('as1', 'a1', $1, 's-online', '[]'::jsonb, '', 1, 'returned', now(), now())`, stu.ID)
	mustExec(`INSERT INTO question_results (
			id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no,
			verdict, score, max_score, status, updated_at
		) VALUES
			('qr-plain', 's-online', 'pq-plain', 'pq-plain', 'q-plain', 0, '1', 'wrong', 0, 5, 'ok', now()),
			('qr-mistake', 's-online', 'pq-mistake', 'pq-mistake', 'q-mistake', 1, '2', 'wrong', 0, 5, 'ok', now()),
			('qr-offline', 's-offline', 'pq-offline', 'pq-offline', 'q-offline', 0, '1', 'wrong', 0, 5, 'ok', now())`)
	mustExec(`INSERT INTO mistakes (
			id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
			figure_image_key, figure_mode, history_result_ids, created_at, updated_at
		) VALUES
			('m-mistake', $1, 'qr-mistake', 'pq-mistake', 'q-mistake', 'M', 'S', $2, 'image', '[]'::jsonb, now(), now())`,
		stu.ID, mistakeStemKey)

	img := makeWhiteJPEG(t, 40, 40, false)
	for _, key := range []string{plainStemKey, plainOptKey, mistakeStemKey, mistakeOptKey, offlineStemKey, offlineOptKey} {
		if err := store.Put(ctx, key, img); err != nil {
			t.Fatalf("store.Put(%s): %v", key, err)
		}
	}

	var actor assets.Actor
	svc, err := NewService(Deps{
		Pool:  h.Pool,
		Store: store,
		Auth:  func(*http.Request) (assets.Actor, error) { return actor, nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })

	status := func(a assets.Actor, path string) int {
		t.Helper()
		actor = a
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec.Code
	}
	expect := func(a assets.Actor, path string, want int) {
		t.Helper()
		if got := status(a, path); got != want {
			t.Fatalf("GET %s as %s: want %d, got %d", path, a.ID, want, got)
		}
	}

	onlinePlainPaths := []string{
		"/api/questions/q-plain/figure",
		"/api/questions/q-plain/options/A/figure",
		"/api/papers/p1/questions/pq-plain/options/A/figure",
	}
	onlineMistakePaths := []string{
		"/api/questions/q-mistake/figure",
		"/api/questions/q-mistake/options/A/figure",
		"/api/papers/p1/questions/pq-mistake/options/A/figure",
	}
	offlinePaths := []string{
		"/api/questions/q-offline/figure",
		"/api/questions/q-offline/options/A/figure",
		"/api/papers/p1/questions/pq-offline/options/A/figure",
	}

	for _, p := range append(append([]string{}, onlinePlainPaths...), append(onlineMistakePaths, offlinePaths...)...) {
		expect(stu, p, http.StatusOK)
	}
	expect(stu, "/api/student/mistakes/m-mistake/figure", http.StatusOK)

	mustExec(`DELETE FROM memberships WHERE id = 'mem-a'`)

	for _, p := range onlinePlainPaths {
		expect(stu, p, http.StatusForbidden)
	}
	for _, p := range onlineMistakePaths {
		expect(stu, p, http.StatusForbidden)
	}
	for _, p := range offlinePaths {
		expect(stu, p, http.StatusForbidden)
	}
	expect(stu, "/api/student/mistakes/m-mistake/figure", http.StatusForbidden)
	expect(teacher, "/api/questions/q-plain/figure", http.StatusOK)

	mustExec("UPDATE batches SET class_id=NULL WHERE id='b-online'")
	for _, p := range onlineMistakePaths {
		expect(stu, p, http.StatusForbidden)
	}
	mustExec("INSERT INTO memberships (id,class_id,student_id,joined_at) VALUES ('mem-a','c1',$1,now())", stu.ID)
	for _, p := range onlineMistakePaths {
		expect(stu, p, http.StatusForbidden)
	}
}
