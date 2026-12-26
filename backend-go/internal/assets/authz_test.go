package assets

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestAssetsAuthorizeRead_ThreeRoles_And_FourBypassesClosed(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	t1 := Actor{ID: "u-t1", Username: "teacher1", Role: "teacher"}
	t2 := Actor{ID: "u-t2", Username: "teacher2", Role: "teacher"}
	admin := Actor{ID: "u-admin", Username: "admin1", Role: "admin"}
	stu := Actor{ID: "u-stu", Username: "student1", Role: "student"}

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	for _, u := range []Actor{t1, t2, admin, stu} {
		mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1, $2, $3, 'hash', '{}'::jsonb, now())`,
			u.ID, u.Username, u.Role)
	}

	qID := "q-" + uuid.NewString()[:8]
	qSlotID := "q-slot-" + uuid.NewString()[:8]
	qReboundID := "q-reb-" + uuid.NewString()[:8]
	pID := "p-" + uuid.NewString()[:8]
	pOtherID := "p-oth-" + uuid.NewString()[:8]
	pqID := "pq-" + uuid.NewString()[:8]
	pqSlotID := "pq-slot-" + uuid.NewString()[:8]
	pqOtherID := "pq-oth-" + uuid.NewString()[:8]
	cID := "c-" + uuid.NewString()[:8]
	bID := "b-" + uuid.NewString()[:8]
	bWithdrawnID := "b-wd-" + uuid.NewString()[:8]
	aID := "a-" + uuid.NewString()[:8]
	sID := "s-" + uuid.NewString()[:8]
	sWithdrawnID := "s-wd-" + uuid.NewString()[:8]
	asID := "as-" + uuid.NewString()[:8]
	qrID := "qr-" + uuid.NewString()[:8]
	qrSlotID := "qr-slot-" + uuid.NewString()[:8]
	qrWithdrawnID := "qr-wd-" + uuid.NewString()[:8]
	mWithdrawnID := "m-wd-" + uuid.NewString()[:8]
	mVisibleID := "m-vis-" + uuid.NewString()[:8]

	qFigKey := "questions/" + qID + "/figures/fig.png"
	qWithdrawnCropKey := "questions/" + qID + "/figures/withdrawn-secret.png"
	qReboundFigKey := "questions/" + qReboundID + "/figures/rebound.png"
	paperPDFKey := "papers/" + pID + "/source.pdf"
	pqFigKey := "papers/" + pID + "/questions/" + pqSlotID + "/figures/slot.png"
	pqUnrefKey := "papers/" + pID + "/questions/" + pqSlotID + "/figures/unreferenced.png"
	subOrigKey := "submissions/" + sID + "/orig-upload.png"
	subSliceKey := "submissions/" + sID + "/slices/1-abc.png"
	subPageKey := "submissions/" + sID + "/pages/page-1-full.png"
	mWithdrawnKey := "mistakes/" + mWithdrawnID + "/withdrawn.png"

	pngBytes := makeSmallPNG(t)
	for _, k := range []string{
		qFigKey, qWithdrawnCropKey, qReboundFigKey, pqFigKey, pqUnrefKey,
		subOrigKey, subSliceKey, subPageKey, mWithdrawnKey,
	} {
		_ = store.Put(ctx, k, pngBytes)
	}
	_ = store.Put(ctx, paperPDFKey, []byte("%PDF-1.7\nsecret"))

	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, 'Math', '123456', now())`, cID, t1.ID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('m1', $1, $2, now())`, cID, stu.ID)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, created_at, updated_at) VALUES
		($1, $3, 'P1', 'math', '[]'::jsonb, 1, 'done', now(), now()),
		($2, $3, 'P2', 'math', '[]'::jsonb, 1, 'done', now(), now())`, pID, pOtherID, t1.ID)
	mustExec(`INSERT INTO questions (id, owner_id, subject, kind, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		($1, $4, 'math', 'written', 'Q1', $5, 'image', now(), now()),
		($2, $4, 'math', 'written', 'QSlot', $6, 'image', now(), now()),
		($3, $4, 'math', 'written', 'QRebound', $7, 'image', now(), now())`,
		qID, qSlotID, qReboundID, t1.ID, qFigKey, pqFigKey, qReboundFigKey)

	// pqID is currently rebound to qReboundID while historical qrID records qr.question_id = qID!
	// pqSlotID references qSlotID whose authoritative figure_image_key is pqFigKey.
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		($1, $2, $3, $4, 0, '1', 5, now(), now()),
		($5, $2, $6, $4, 1, '2', 5, now(), now()),
		($7, $8, $9, $4, 0, '1', 5, now(), now())`,
		pqID, pID, qReboundID, t1.ID, pqSlotID, qSlotID, pqOtherID, pOtherID, qID)

	// bID: online published+returned; bWithdrawnID: unpublished offline batch
	mustExec(`INSERT INTO batches (id, owner_id, paper_id, title, class_id, published, show_answers, created_at) VALUES
		($1, $3, $4, 'B1', $5, true, true, now()),
		($2, $3, $6, 'B-WD', $5, false, true, now())`, bID, bWithdrawnID, t1.ID, pID, cID, pOtherID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, 'HW1', now(), now())`, aID, t1.ID, cID, bID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES
		($1, $2, $3, 'S1', $4::jsonb, 'done', now(), now()),
		($5, $6, $3, 'S-WD', '[]'::jsonb, 'done', now(), now())`,
		sID, bID, stu.ID, `[{"key":"`+subOrigKey+`"}]`, sWithdrawnID, bWithdrawnID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES ($1, $2, $3, $4, 'returned', now(), now())`, asID, aID, stu.ID, sID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES
		($1, $2, $3, $3, $4, 0, '1', 'correct', 5, 5, 'ok', now()),
		($5, $2, $6, $6, $7, 1, '2', 'correct', 5, 5, 'ok', now()),
		($8, $9, $10, $10, $4, 0, '1', 'wrong', 0, 5, 'ok', now())`,
		qrID, sID, pqID, qID, qrSlotID, pqSlotID, qSlotID, qrWithdrawnID, sWithdrawnID, pqOtherID)

	// mWithdrawnID belongs to withdrawn bWithdrawnID; mVisibleID belongs to visible bID (both share qID!)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		($1, $3, $4, $5, $6, 'M-WD', 'S', $7, 'image', now(), now()),
		($2, $3, $8, $9, $6, 'M-VIS', 'S', $10, 'image', now(), now())`,
		mWithdrawnID, mVisibleID, stu.ID, qrWithdrawnID, pqOtherID, qID, mWithdrawnKey, qrID, pqID, qFigKey)

	var actor Actor
	svc, err := NewService(Deps{
		Pool:  h.Pool,
		Store: store,
		Auth:  func(r *http.Request) (Actor, error) { return actor, nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	get := func(a Actor, path string, inm string) *http.Response {
		actor = a
		req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
		if inm != "" {
			req.Header.Set("If-None-Match", inm)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		return resp
	}

	// Owner teacher -> 200 + headers + ETag 304; other teacher -> 403; admin -> 200
	r1 := get(t1, "/api/assets/"+qFigKey, "")
	etag := r1.Header.Get("ETag")
	if r1.StatusCode != 200 || r1.Header.Get("X-Content-Type-Options") != "nosniff" || r1.Header.Get("Vary") != "Cookie" || !strings.Contains(r1.Header.Get("Cache-Control"), "private") {
		t.Fatalf("unexpected headers/status: %d %+v", r1.StatusCode, r1.Header)
	}
	r1.Body.Close()
	r304 := get(t1, "/api/assets/"+qFigKey, etag)
	r304.Body.Close()
	if r304.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", r304.StatusCode)
	}
	if r := get(t2, "/api/assets/"+qFigKey, ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("other teacher must get 403, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}
	if r := get(admin, "/api/assets/"+qFigKey, ""); r.StatusCode != 200 {
		r.Body.Close()
		t.Fatalf("admin must get 200, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}

	// Student sees authoritative qFigKey and pqFigKey, NOT raw paper PDF
	for _, okKey := range []string{qFigKey, pqFigKey, subSliceKey, subPageKey, subOrigKey} {
		r := get(stu, "/api/assets/"+okKey, "")
		r.Body.Close()
		if r.StatusCode != 200 {
			t.Fatalf("expected 200 for returned student on %s, got %d", okKey, r.StatusCode)
		}
	}
	if r := get(stu, "/api/assets/"+paperPDFKey, ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("student reading raw paper PDF must get 403, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}

	// Bypass #2 (R1 P0-2): withdrawn crop under questions/{qID}/figures/* NOT referenced by questions row -> 403!
	if r := get(stu, "/api/assets/"+qWithdrawnCropKey, ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("unreferenced withdrawn crop under questions/ MUST be 403, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}

	// Bypass #3 (R1 P0-2 / R2 P1-3): mistakes/{mWithdrawnID}/* MUST be 403 despite mVisibleID sharing qID!
	if r := get(stu, "/api/assets/"+mWithdrawnKey, ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("withdrawn mistake asset MUST be 403 (no cross-mistake fallback), got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}

	// Bypass #4 (R1 P0-2): papers/{pID}/questions/{pqID}/figures/unreferenced.png and wrong paperId -> 403!
	if r := get(stu, "/api/assets/"+pqUnrefKey, ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("unreferenced paper_question figure MUST be 403, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}
	if r := get(stu, "/api/assets/papers/"+pOtherID+"/questions/"+pqSlotID+"/figures/slot.png", ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("mismatched paperId/pqId MUST be 403, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}

	// R1 P0-3 SQL variant rebind guard: qrID recorded qID while pqID was rebound to qReboundID -> 403 on qReboundFigKey!
	if r := get(stu, "/api/assets/"+qReboundFigKey, ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("rebound variant question MUST NOT be readable via old qrID, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}

	// Bypass #1 (R1 P0-2): unreturn online assignment -> slices/ & pages/ MUST return 403 while own orig upload stays 200
	mustExec(`UPDATE assignment_submissions SET state = 'submitted' WHERE id = $1`, asID)
	for _, blocked := range []string{subSliceKey, subPageKey, qFigKey} {
		r := get(stu, "/api/assets/"+blocked, "")
		r.Body.Close()
		if r.StatusCode != 403 {
			t.Fatalf("unreturned online batch MUST block %s with 403, got %d", blocked, r.StatusCode)
		}
	}
	if r := get(stu, "/api/assets/"+subOrigKey, ""); r.StatusCode != 200 {
		r.Body.Close()
		t.Fatalf("enrolled student's own online upload should remain 200, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}

	// Removing class membership blocks even student's own online submission asset -> 403!
	mustExec(`DELETE FROM memberships WHERE id = 'm1'`)
	if r := get(stu, "/api/assets/"+subOrigKey, ""); r.StatusCode != 403 {
		r.Body.Close()
		t.Fatalf("unenrolled student MUST get 403 on online submission, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}
}
