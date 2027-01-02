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
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestFiguresRecropLiftsIncompleteAndAutoPromotesVerifiedPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	t1 := assets.Actor{ID: "u-recrop-t1", Username: "teacher_recrop", Role: "teacher"}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1, 'teacher_recrop', 'teacher', 'h', '{}'::jsonb, now())`, t1.ID)

	pageKey := "papers/pLib/pages/page-1-full.jpg"
	draftPageKey := "papers/pDraft/pages/page-1-full.jpg"
	_ = store.Put(ctx, pageKey, makeWhiteJPEG(t, 400, 600, false))
	_ = store.Put(ctx, draftPageKey, makeWhiteJPEG(t, 400, 600, false))

	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, page_count, status, source_kind, created_at, updated_at) VALUES
		('pLib', $1, '正式插图卷', '物理', '[]'::jsonb, 1, 'done', 'library', now(), now()),
		('pDraft', $1, '草稿插图卷', '物理', '[]'::jsonb, 1, 'done', 'draft', now(), now())`, t1.ID)
	mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key) VALUES
		($1, 'paper', 'pLib', 'pLib', 1, 400, 600, $3, $3),
		($2, 'paper', 'pDraft', 'pDraft', 1, 400, 600, $4, $4)`,
		DocumentPageIDFor("paper", "pLib", "pLib", 1),
		DocumentPageIDFor("paper", "pDraft", "pDraft", 1),
		pageKey, draftPageKey)

	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, stem_latex, analysis_latex, answer_source, figure_kind, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q-inc-ai', $1, 'incomplete', '物理', 'written', '观察实验装置图并回答问题', 'AI初解', 'ai_generated', 'illustration', 'questions/q-inc-ai/figures/docx-legacy.png', 'image', now(), now()),
		('q-inc-teacher', $1, 'incomplete', '物理', 'written', '观察光学实验图并计算焦点', '教师核验解析', 'teacher', 'illustration', 'questions/q-inc-teacher/figures/docx-legacy.png', 'image', now(), now()),
		('q-inc-draft', $1, 'incomplete', '物理', 'written', '草稿卷实验装置图', '教师核验解析', 'teacher', 'illustration', 'questions/q-inc-draft/figures/docx-legacy.png', 'image', now(), now())`,
		t1.ID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pq-ai', 'pLib', 'q-inc-ai', $1, 0, '1', 5, now(), now()),
		('pq-teacher', 'pLib', 'q-inc-teacher', $1, 1, '2', 5, now(), now()),
		('pq-draft', 'pDraft', 'q-inc-draft', $1, 0, '1', 5, now(), now())`, t1.ID)

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		Auth:    func(r *http.Request) (assets.Actor, error) { return t1, nil },
		DataDir: dataDir, WorkDir: workDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(r chi.Router) { svc.MountRoutes(r) })
	srv := httptest.NewServer(router)
	defer srv.Close()

	recrop := func(path string) PaperQuestionView {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(`{"page":1,"bbox":[100,100,450,450]}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s failed: %d %s", path, resp.StatusCode, string(b))
		}
		var view PaperQuestionView
		if err := json.Unmarshal(b, &view); err != nil {
			t.Fatalf("decode recrop response %s: %v", string(b), err)
		}
		return view
	}

	viewAI := recrop("/api/papers/pLib/questions/pq-ai/recrop-figure")
	viewTeacher := recrop("/api/questions/q-inc-teacher/recrop-figure")
	viewDraft := recrop("/api/papers/pDraft/questions/pq-draft/recrop-figure")
	if viewAI.PoolStatus != "candidate" || viewTeacher.PoolStatus != "verified" || viewDraft.PoolStatus != "candidate" {
		t.Fatalf("recrop HTTP response poolStatus mismatch: ai=%q teacher=%q draft=%q", viewAI.PoolStatus, viewTeacher.PoolStatus, viewDraft.PoolStatus)
	}

	for qid, want := range map[string]string{
		"q-inc-ai":      "candidate",
		"q-inc-teacher": "verified",
		"q-inc-draft":   "candidate",
	} {
		var got string
		if err := h.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, qid).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("question %s pool_status=%q after recrop, want %q", qid, got, want)
		}
	}
}
