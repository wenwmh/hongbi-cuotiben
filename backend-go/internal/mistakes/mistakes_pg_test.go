package mistakes_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

const (
	mTestOrigin = "https://hongbi.test"
	mTestEncKey = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

type mistakeFixture struct {
	t      *testing.T
	pg     *testpg.Harness
	store  *storage.LocalFS
	server *httpx.Server
}

func newMistakeFixture(t *testing.T) *mistakeFixture {
	t.Helper()
	pg := testpg.Open(t)
	dir := t.TempDir()
	store, err := storage.NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	box, err := crypto.NewSecretBox(mTestEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: &config.Config{
			PublicOrigin:    mTestOrigin,
			CookieSecure:    true,
			Brand:           config.DefaultBrandConfig,
			StorageDriver:   "local",
			LocalStorageDir: dir,
		},
		Pool:    pg.Pool,
		Box:     box,
		Storage: store,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() { httpx.CloseM2CHubs(srv) })
	return &mistakeFixture{t: t, pg: pg, store: store, server: srv}
}

func (f *mistakeFixture) seedUser(id, username, role, password string) {
	f.t.Helper()
	hash, _ := crypto.HashPassword(password)
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, false, '{}'::jsonb, $5)`,
		id, username, role, hash, time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC),
	)
	if err != nil {
		f.t.Fatalf("seedUser: %v", err)
	}
}

func (f *mistakeFixture) login(username, password string) *http.Cookie {
	f.t.Helper()
	rec := f.doJSON(http.MethodPost, "/auth/login", map[string]string{
		"username": username, "password": password,
	}, nil)
	if rec.Code != http.StatusOK {
		f.t.Fatalf("login failed: %d %s", rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			return c
		}
	}
	f.t.Fatal("missing cookie")
	return nil
}

func (f *mistakeFixture) doJSON(method, path string, body any, cookie *http.Cookie) *httptest.ResponseRecorder {
	f.t.Helper()
	var rdr io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rdr = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "/api"+path, rdr)
	req.RemoteAddr = "198.51.100.33:12345"
	req.Header.Set("Origin", mTestOrigin)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(rec, req)
	return rec
}

func decodeM[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode (%d %s): %v", rec.Code, rec.Body.String(), err)
	}
	return out
}

func TestMistakesOverviewScopeIsolationSlotMismatchAndBulkCRUD(t *testing.T) {
	f := newMistakeFixture(t)
	f.seedUser("t1", "teacher_m1", "teacher", "StrongPass!1234")
	f.seedUser("t2", "teacher_m2", "teacher", "StrongPass!1234")
	f.seedUser("stuA", "student_a", "student", "StrongPass!1234")
	f.seedUser("stuB", "student_b", "student", "StrongPass!1234")
	c1 := f.login("teacher_m1", "StrongPass!1234")
	c2 := f.login("teacher_m2", "StrongPass!1234")

	ctx := context.Background()
	now := time.Date(2026, 5, 10, 0, 0, 0, 0, time.UTC)

	// Seed 2 classes, 2 batches, 2 submissions, pool questions, paper & slot, results, and mistakes
	seedStmts := []string{
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES
		  ('cls-a', 't1', '一班', '111111', $1),
		  ('cls-b', 't1', '二班', '222222', $1)`,
		`INSERT INTO topics (id, owner_id, title, created_at) VALUES
		  ('tp-1', 't1', '二次函数', $1),
		  ('tp-other', 't2', '他人专题', $1)`,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, created_at, updated_at) VALUES
		  ('p-m1', 't1', '月考卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', $1, $1)`,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, analysis_latex, normalized_text, created_at, updated_at) VALUES
		  ('q-orig', 't1', 'verified', '数学', 'written', 5, '历史原题干 $a+b=1$', '历史原解析', '历史原题干 a+b=1', $1, $1),
		  ('q-new',  't1', 'verified', '数学', 'written', 5, '新变式题干 $c+d=2$', '新变式解析', '新变式题干 c+d=2', $1, $1)`,
		`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex, analysis_latex, normalized_text, created_at, updated_at) VALUES
		  ('pq-m1', 'p-m1', 't1', 'q-orig', 0, '1', 'written', 5, '历史原题干 $a+b=1$', '历史原解析', '历史原题干 a+b=1', $1, $1)`,
		`INSERT INTO batches (id, owner_id, title, class_id, paper_id, created_at) VALUES
		  ('bat-a', 't1', '一班测验', 'cls-a', 'p-m1', $1),
		  ('bat-b', 't1', '二班测验', 'cls-b', 'p-m1', $1)`,
		`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES
		  ('sub-a', 'bat-a', 'stuA', '学生甲', '[]'::jsonb, 'done', $1, $1),
		  ('sub-b', 'bat-b', 'stuB', '学生乙', '[]'::jsonb, 'done', $1, $1)`,
		`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		  ('qr-a', 'sub-a', 'pq-m1', 'q-orig', 0, '1', 1, 'wrong', 0, 5, 'ok', '甲错解 $x=9$', $1),
		  ('qr-b', 'sub-b', 'pq-m1', 'q-orig', 0, '1', 1, 'wrong', 0, 5, 'ok', '乙错解 $x=8$', $1)`,
		`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, topic_ids, normalized_text, created_at, updated_at) VALUES
		  ('m-a', 't1', 'qr-a', 'pq-m1', 'q-orig', '一班第1题', '历史原题干 $a+b=1$', '甲错解 $x=9$', '历史原解析', '["tp-1"]'::jsonb, '历史原题干 a+b=1', $1, $1),
		  ('m-b', 't1', 'qr-b', 'pq-m1', 'q-orig', '二班第1题', '历史原题干 $a+b=1$', '乙错解 $x=8$', '历史原解析', '[]'::jsonb, '历史原题干 a+b=1', $1, $1)`,
	}
	for _, stmt := range seedStmts {
		if _, err := f.pg.Pool.Exec(ctx, stmt, now); err != nil {
			t.Fatalf("seed mistakes data: %v", err)
		}
	}

	// 1. Overview with classId=cls-a: highFrequency=1, total=1, students ONLY contains stuA (zero cross-class leak!)
	ovRec := f.doJSON(http.MethodGet, "/mistakes/overview?classId=cls-a", nil, c1)
	if ovRec.Code != http.StatusOK {
		t.Fatalf("overview failed: %d %s", ovRec.Code, ovRec.Body.String())
	}
	ov := decodeM[mistakes.MistakeOverviewResponse](t, ovRec)
	if ov.Total != 1 || ov.HighFrequency != 1 || len(ov.Students) != 1 || ov.Students[0].Value != "stuA" {
		t.Fatalf("unexpected overview for cls-a: %+v", ov)
	}
	// Cross-teacher classId MUST return 403
	if rec := f.doJSON(http.MethodGet, "/mistakes/overview?classId=cls-a", nil, c2); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 cross-teacher overview, got %d", rec.Code)
	}

	// 2. GET /mistakes?classId=cls-a&studentId=stuA returns ONLY stuA's mistake and never leaks stuB's studentWrongLatex
	listRec := f.doJSON(http.MethodGet, "/mistakes?classId=cls-a&studentId=stuA&topicId=tp-1", nil, c1)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list mistakes failed: %d %s", listRec.Code, listRec.Body.String())
	}
	items := decodeM[[]mistakes.MistakeView](t, listRec)
	if len(items) != 1 || items[0].ID != "m-a" || items[0].StudentWrongLatex != "甲错解 $x=9$" {
		t.Fatalf("unexpected class/student filtered list: %+v", items)
	}

	// 3. Slot rebind historicalMistake protection: rebind pq-m1 to q-new while qr-a stays on q-orig & m-a was overwritten!
	rebindStmts := []string{
		`UPDATE paper_questions SET question_id = 'q-new', stem_latex = '新变式题干 $c+d=2$' WHERE id = 'pq-m1'`,
		`UPDATE question_results SET question_id = 'q-new' WHERE id = 'qr-b'`,
		`UPDATE mistakes SET question_id = 'q-new', stem_latex = '被污染的新变式' WHERE id = 'm-a'`,
		`UPDATE mistakes SET question_id = 'q-new' WHERE id = 'm-b'`,
	}
	for _, stmt := range rebindStmts {
		if _, err := f.pg.Pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("simulate slot rebind: %v", err)
		}
	}
	// Overview must split m-a into unbound (highFrequency drops to 0, total becomes 2!)
	ovAfter := decodeM[mistakes.MistakeOverviewResponse](t, f.doJSON(http.MethodGet, "/mistakes/overview?classId=cls-a", nil, c1))
	if ovAfter.Total != 2 || ovAfter.HighFrequency != 0 {
		t.Fatalf("expected slot_mismatch split total=2 highFreq=0, got %+v", ovAfter)
	}
	// Detail of m-a must restore historical stem_latex from q-orig and detach paperQuestionId=null
	detA := decodeM[mistakes.MistakeView](t, f.doJSON(http.MethodGet, "/mistakes/m-a", nil, c1))
	if detA.PaperQuestionID != nil || detA.StemLatex != "历史原题干 $a+b=1$" || detA.QuestionID == nil || *detA.QuestionID != "q-orig" {
		t.Fatalf("expected historicalMistake restoration, got pq=%v q=%v stem=%q", detA.PaperQuestionID, detA.QuestionID, detA.StemLatex)
	}

	// 4. Create manual mistake with inline figureImage, patch mastered/favorite, add correction with image & fetch image
	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 'I', 'H', 'D', 'R'}
	pngB64 := base64.StdEncoding.EncodeToString(pngBytes)
	createRec := f.doJSON(http.MethodPost, "/mistakes", map[string]any{
		"title":       "手录勾股定理错题",
		"stemLatex":   "直角三角形两直角边为 3 和 4，求斜边",
		"figureImage": map[string]string{"mime": "image/png", "data": pngB64},
	}, c1)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create mistake failed: %d %s", createRec.Code, createRec.Body.String())
	}
	createdM := decodeM[mistakes.MistakeView](t, createRec)
	if createdM.FigureImageKey == nil || *createdM.FigureImageKey == "" {
		t.Fatal("expected figureImageKey persisted on create")
	}

	// Keyword search q=勾股定理 hits createdM
	kwRec := f.doJSON(http.MethodGet, "/mistakes?q=%E5%8B%BE%E8%82%A1%E5%AE%9A%E7%90%86", nil, c1)
	kwItems := decodeM[[]mistakes.MistakeView](t, kwRec)
	if len(kwItems) != 1 || kwItems[0].ID != createdM.ID || kwItems[0].MatchMeta == nil {
		t.Fatalf("unexpected keyword search result: %+v", kwItems)
	}

	// Add correction with image & GET /mistakes/:id/corrections/0/image
	corrRec := f.doJSON(http.MethodPost, "/mistakes/"+createdM.ID+"/corrections", map[string]any{
		"answer":    "斜边为 5",
		"imageData": pngB64,
		"imageMime": "image/png",
	}, c1)
	if corrRec.Code != http.StatusOK {
		t.Fatalf("add correction failed: %d %s", corrRec.Code, corrRec.Body.String())
	}
	imgRec := f.doJSON(http.MethodGet, "/mistakes/"+createdM.ID+"/corrections/0/image", nil, c1)
	if imgRec.Code != http.StatusOK || imgRec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("get correction image failed: %d %s", imgRec.Code, imgRec.Header().Get("Content-Type"))
	}

	// 5. Bulk operations: master, cross-owner topic guard 403, PR #75 bulk delete
	if rec := f.doJSON(http.MethodPost, "/mistakes/bulk", map[string]any{
		"ids": []string{createdM.ID}, "action": "add_topic", "topicId": "tp-other",
	}, c1); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 binding another teacher's topic, got %d", rec.Code)
	}
	bulkMast := f.doJSON(http.MethodPost, "/mistakes/bulk", map[string]any{
		"ids": []string{"m-a", createdM.ID}, "action": "master",
	}, c1)
	if bulkMast.Code != http.StatusOK || decodeM[map[string]int](t, bulkMast)["updated"] != 2 {
		t.Fatalf("bulk master failed: %d %s", bulkMast.Code, bulkMast.Body.String())
	}
	bulkDel := f.doJSON(http.MethodPost, "/mistakes/bulk", map[string]any{
		"ids": []string{"m-a", createdM.ID}, "action": "delete",
	}, c1)
	if bulkDel.Code != http.StatusOK || decodeM[map[string]int](t, bulkDel)["updated"] != 2 {
		t.Fatalf("bulk delete failed: %d %s", bulkDel.Code, bulkDel.Body.String())
	}
	if rec := f.doJSON(http.MethodGet, "/mistakes/"+createdM.ID, nil, c1); rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after bulk delete, got %d", rec.Code)
	}
}
