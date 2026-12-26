package assets

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

type assetsAuthzFixture struct {
	t       *testing.T
	h       *testpg.Harness
	ctx     context.Context
	store   *storage.LocalFS
	handler http.Handler
	actor   Actor
}

func newAssetsAuthzFixture(t *testing.T) *assetsAuthzFixture {
	t.Helper()
	h := testpg.Open(t)
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	f := &assetsAuthzFixture{t: t, h: h, ctx: context.Background(), store: store}
	svc, err := NewService(Deps{
		Pool:  h.Pool,
		Store: store,
		Auth:  func(*http.Request) (Actor, error) { return f.actor, nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	f.handler = router
	return f
}

func (f *assetsAuthzFixture) mustExec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.h.Pool.Exec(f.ctx, sql, args...); err != nil {
		f.t.Fatalf("exec failed: %v\nsql: %s", err, sql)
	}
}

func (f *assetsAuthzFixture) put(key string, data []byte) {
	f.t.Helper()
	if err := f.store.Put(f.ctx, key, data); err != nil {
		f.t.Fatalf("store.Put(%s): %v", key, err)
	}
}

func (f *assetsAuthzFixture) status(actor Actor, key string) int {
	f.t.Helper()
	f.actor = actor
	req := httptest.NewRequest(http.MethodGet, "/api/assets/"+key, nil)
	rec := httptest.NewRecorder()
	f.handler.ServeHTTP(rec, req)
	return rec.Code
}

func (f *assetsAuthzFixture) expectStatus(actor Actor, key string, want int) {
	f.t.Helper()
	if got := f.status(actor, key); got != want {
		f.t.Fatalf("GET /api/assets/%s as %s: want %d, got %d", key, actor.ID, want, got)
	}
}

func TestAssetsAuthorizeRead_AssignmentSubpathIsolation_PG16(t *testing.T) {
	f := newAssetsAuthzFixture(t)
	teacher := Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	otherTeacher := Actor{ID: "u-t2", Username: "teacher2", Role: "teacher"}
	admin := Actor{ID: "u-admin", Username: "admin", Role: "admin"}
	stuA := Actor{ID: "stu-a", Username: "student_a", Role: "student"}
	stuB := Actor{ID: "stu-b", Username: "student_b", Role: "student"}
	stuOut := Actor{ID: "stu-out", Username: "student_out", Role: "student"}

	for _, u := range []Actor{teacher, otherTeacher, admin, stuA, stuB, stuOut} {
		f.mustExec(
			`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
			 VALUES ($1, $2, $3, 'hash', '{}'::jsonb, now())`,
			u.ID, u.Username, u.Role,
		)
	}
	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c1', $1, 'Math', '123456', now())`, teacher.ID)
	f.mustExec(
		`INSERT INTO memberships (id, class_id, student_id, joined_at)
		 VALUES ('mem-a', 'c1', $1, now()), ('mem-b', 'c1', $2, now())`,
		stuA.ID, stuB.ID,
	)

	guideKey := "assignments/a1/attachments/guide.pdf"
	stuAKey := "assignments/a1/students/" + stuA.ID + "/rev-1/foo.jpg"
	stuBKey := "assignments/a1/students/" + stuB.ID + "/rev-1/foo.jpg"
	stuOutKey := "assignments/a1/students/" + stuOut.ID + "/rev-1/foo.jpg"
	f.mustExec(
		`INSERT INTO batches (id, owner_id, title, class_id, published, created_at)
		 VALUES ('b1', $1, 'HW batch', 'c1', true, now())`,
		teacher.ID,
	)
	f.mustExec(
		`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, attachments, created_at, updated_at)
		 VALUES ('a1', $1, 'c1', 'b1', 'HW1', $2::jsonb, now(), now())`,
		teacher.ID, `[{"key":"`+guideKey+`","name":"guide.pdf","mime":"application/pdf","bytes":9}]`,
	)

	fileData := makeSmallPNG(t)
	for _, key := range []string{guideKey, stuAKey, stuBKey, stuOutKey} {
		f.put(key, fileData)
	}

	f.expectStatus(stuA, stuAKey, http.StatusOK)
	f.expectStatus(stuA, stuBKey, http.StatusForbidden)
	f.expectStatus(stuA, guideKey, http.StatusOK)
	f.expectStatus(stuA, "assignments/a1/other/foo.jpg", http.StatusForbidden)
	f.expectStatus(stuA, "assignments/a1/students", http.StatusForbidden)
	f.expectStatus(stuA, "assignments/a1/students//rev-1/foo.jpg", http.StatusForbidden)
	f.expectStatus(stuA, "assignments/a1", http.StatusForbidden)
	f.expectStatus(stuOut, guideKey, http.StatusForbidden)
	f.expectStatus(stuOut, stuOutKey, http.StatusForbidden)
	f.expectStatus(teacher, stuBKey, http.StatusOK)
	f.expectStatus(teacher, guideKey, http.StatusOK)
	f.expectStatus(otherTeacher, stuBKey, http.StatusForbidden)
	f.expectStatus(admin, stuBKey, http.StatusOK)

	f.mustExec(`DELETE FROM memberships WHERE id = 'mem-a'`)
	f.expectStatus(stuA, stuAKey, http.StatusForbidden)
	f.expectStatus(stuA, guideKey, http.StatusForbidden)
	f.expectStatus(stuB, stuBKey, http.StatusOK)
	f.expectStatus(teacher, guideKey, http.StatusOK)
}

func TestAssetsAuthorizeRead_WithdrawnStudentQuestionFigures_PG16(t *testing.T) {
	f := newAssetsAuthzFixture(t)
	teacher := Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	stuA := Actor{ID: "stu-a", Username: "student_a", Role: "student"}
	for _, u := range []Actor{teacher, stuA} {
		f.mustExec(
			`INSERT INTO users (id, username, role, password_hash, prefs, created_at)
			 VALUES ($1, $2, $3, 'hash', '{}'::jsonb, now())`,
			u.ID, u.Username, u.Role,
		)
	}
	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c1', $1, 'Math', '123456', now())`, teacher.ID)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem-a', 'c1', $1, now())`, stuA.ID)

	const (
		qVisPlainKey   = "questions/q-vis-plain/figures/stem.png"
		qVisMistakeKey = "questions/q-vis-mistake/figures/stem.png"
		qPqPlainKey    = "papers/p1/questions/pq-pq-plain/figures/fig.png"
		qPqMistakeKey  = "papers/p1/questions/pq-pq-mistake/figures/fig.png"
		qOfflineKey    = "questions/q-offline/figures/stem.png"
		qPqOfflineKey  = "papers/p1/questions/pq-pq-offline/figures/fig.png"
	)

	f.mustExec(
		`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, source_kind, created_at, updated_at)
		 VALUES ('p1', $1, 'P1', 'math', '[]'::jsonb, 0, 'done', 'library', now(), now())`,
		teacher.ID,
	)
	f.mustExec(
		`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		 ('q-vis-plain', $1, 'math', 'written', 'Q1', $2, 'image', now(), now()),
		 ('q-vis-mistake', $1, 'math', 'written', 'Q2', $3, 'image', now(), now()),
		 ('q-pq-plain', $1, 'math', 'written', 'Q3', $4, 'image', now(), now()),
		 ('q-pq-mistake', $1, 'math', 'written', 'Q4', $5, 'image', now(), now()),
		 ('q-offline', $1, 'math', 'written', 'Q5', $6, 'image', now(), now()),
		 ('q-pq-offline', $1, 'math', 'written', 'Q6', $7, 'image', now(), now())`,
		teacher.ID, qVisPlainKey, qVisMistakeKey, qPqPlainKey, qPqMistakeKey, qOfflineKey, qPqOfflineKey,
	)
	f.mustExec(
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		 ('pq-vis-plain', 'p1', 'q-vis-plain', $1, 0, '1', 5, now(), now()),
		 ('pq-vis-mistake', 'p1', 'q-vis-mistake', $1, 1, '2', 5, now(), now()),
		 ('pq-pq-plain', 'p1', 'q-pq-plain', $1, 2, '3', 5, now(), now()),
		 ('pq-pq-mistake', 'p1', 'q-pq-mistake', $1, 3, '4', 5, now(), now()),
		 ('pq-pq-offline', 'p1', 'q-pq-offline', $1, 4, '5', 5, now(), now())`,
		teacher.ID,
	)
	f.mustExec(
		`INSERT INTO batches (id, owner_id, paper_id, title, class_id, published, created_at) VALUES
		 ('b-online', $1, 'p1', 'Online HW', 'c1', true, now()),
		 ('b-offline', $1, 'p1', 'Offline HW', 'c1', true, now())`,
		teacher.ID,
	)
	f.mustExec(
		`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at)
		 VALUES ('a1', $1, 'c1', 'b-online', 'Online HW', now(), now())`,
		teacher.ID,
	)
	f.mustExec(
		`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES
		 ('s-online', 'b-online', $1, 'student_a', '[]'::jsonb, 'done', now(), now()),
		 ('s-offline', 'b-offline', $1, 'student_a', '[]'::jsonb, 'done', now(), now())`,
		stuA.ID,
	)
	f.mustExec(
		`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, updated_at)
		 VALUES ('as1', 'a1', $1, 's-online', '[]'::jsonb, '', 1, 'returned', now(), now())`,
		stuA.ID,
	)
	f.mustExec(
		`INSERT INTO question_results (
			id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no,
			verdict, score, max_score, status, updated_at
		) VALUES
		 ('qr-vis-plain', 's-online', 'pq-vis-plain', 'pq-vis-plain', 'q-vis-plain', 0, '1', 'wrong', 0, 5, 'ok', now()),
		 ('qr-vis-mistake', 's-online', 'pq-vis-mistake', 'pq-vis-mistake', 'q-vis-mistake', 1, '2', 'wrong', 0, 5, 'ok', now()),
		 ('qr-pq-plain', 's-online', 'pq-pq-plain', 'pq-pq-plain', 'q-pq-plain', 2, '3', 'wrong', 0, 5, 'ok', now()),
		 ('qr-pq-mistake', 's-online', 'pq-pq-mistake', 'pq-pq-mistake', 'q-pq-mistake', 3, '4', 'wrong', 0, 5, 'ok', now()),
		 ('qr-offline-pq', 's-offline', 'pq-pq-offline', 'pq-pq-offline', 'q-pq-offline', 0, '1', 'wrong', 0, 5, 'ok', now()),
		 ('qr-offline-q', 's-offline', NULL, NULL, 'q-offline', 1, '2', 'wrong', 0, 5, 'ok', now())`,
	)
	f.mustExec(
		`INSERT INTO mistakes (
			id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
			figure_image_key, figure_mode, history_result_ids, created_at, updated_at
		) VALUES
		 ('m-vis', $1, 'qr-vis-mistake', 'pq-vis-mistake', 'q-vis-mistake', 'M1', 'S1', $2, 'image', '[]'::jsonb, now(), now()),
		 ('m-pq', $1, 'qr-pq-mistake', 'pq-pq-mistake', 'q-pq-mistake', 'M2', 'S2', $3, 'image', '[]'::jsonb, now(), now())`,
		stuA.ID, qVisMistakeKey, qPqMistakeKey,
	)

	figData := makeSmallPNG(t)
	for _, key := range []string{qVisPlainKey, qVisMistakeKey, qPqPlainKey, qPqMistakeKey, qOfflineKey, qPqOfflineKey} {
		f.put(key, figData)
	}

	f.expectStatus(stuA, qVisPlainKey, http.StatusOK)
	f.expectStatus(stuA, qPqPlainKey, http.StatusOK)
	f.expectStatus(stuA, qVisMistakeKey, http.StatusOK)
	f.expectStatus(stuA, qPqMistakeKey, http.StatusOK)
	f.expectStatus(stuA, qOfflineKey, http.StatusOK)
	f.expectStatus(stuA, qPqOfflineKey, http.StatusOK)

	f.mustExec(`DELETE FROM memberships WHERE id = 'mem-a'`)

	f.expectStatus(stuA, qVisPlainKey, http.StatusForbidden)
	f.expectStatus(stuA, qPqPlainKey, http.StatusForbidden)
	f.expectStatus(stuA, qVisMistakeKey, http.StatusForbidden)
	f.expectStatus(stuA, qPqMistakeKey, http.StatusForbidden)
	f.expectStatus(stuA, qOfflineKey, http.StatusForbidden)
	f.expectStatus(stuA, qPqOfflineKey, http.StatusForbidden)
	f.expectStatus(teacher, qVisPlainKey, http.StatusOK)

	// A returned submission survives class detachment and withdrawal.
	f.mustExec("UPDATE batches SET class_id=NULL WHERE id='b-online'")
	for _, key := range []string{qVisMistakeKey, qPqMistakeKey} {
		f.expectStatus(stuA, key, http.StatusForbidden)
	}
	f.mustExec("INSERT INTO memberships (id,class_id,student_id,joined_at) VALUES ('mem-a','c1',$1,now())", stuA.ID)
	for _, key := range []string{qVisMistakeKey, qPqMistakeKey} {
		f.expectStatus(stuA, key, http.StatusForbidden)
	}
}
