package extract

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon15_RedrawFigureMistakeSyncAuthzGuardsPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()

	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	pngData := makeSmallPNG(t, 120, 80)

	const newSVG = `<svg viewBox="0 0 120 80"><polygon points="10,70 60,10 110,70"/></svg>`
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		args := diagramModelFixture(string(raw))
		quoted, _ := json.Marshal(args)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
	}))
	defer llmSrv.Close()

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/v2/diagram/render-code" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(diagramRenderFixture(newSVG, pngData))
	}))
	defer pySrv.Close()

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	t0 := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := h.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	paperID, qOldID, qTargetID, pqID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at) VALUES ($1, $2, '重绘同步卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', 'done', 'library', $3, $3)`, paperID, teacherID, t0)
	pageKey := "originals/paper/" + paperID + "/page.png"
	if err := store.Put(ctx, pageKey, pngData); err != nil {
		t.Fatal(err)
	}
	dpID := uuid.NewString()
	mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no, width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at) VALUES ($1, 'paper', $2, $2, 1, 0, 1, 120, 80, 0, $3, $3, $4)`, dpID, paperID, pageKey, t0)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_source, figure_kind, figure_mode, usage_count, created_at, updated_at) VALUES ($1, $2, 'verified', '数学', 'written', 5, '旧几何题', 'teacher', 'geometry', 'auto', 0, $3, $3)`, qOldID, teacherID, t0)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_source, figure_kind, figure_mode, figure_image_key, usage_count, created_at, updated_at) VALUES ($1, $2, 'incomplete', '数学', 'written', 5, '已知正方形 ABCD，求面积', 'teacher', 'geometry', 'auto', 'papers/source/figures/crop.png', 1, $3, $3)`, qTargetID, teacherID, t0)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES ($1, $2, $3, $4, 0, '1', 5, $5, $5)`, pqID, paperID, qTargetID, teacherID, t0)
	mustExec(`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_mode, origin, verification_status, verification_note, created_at, updated_at) VALUES (gen_random_uuid(), $1, 'question_stem_figure', $2, '', '[100,100,900,900]', 'default', 'ai', 'unverified', '', $3, $3)`, dpID, pqID, t0)

	students := map[string]string{}
	for _, name := range []string{"detached", "rebound", "left", "unreturned", "resub", "unpub", "online_ok", "off_ok"} {
		uid := uuid.NewString()
		mustExec(`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at) VALUES ($1, $2, 'student', 'hash', 1, false, '{}'::jsonb, $3)`, uid, "c15rd_"+name, t0)
		students[name] = uid
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, '初二三班', '889900', $3)`, clsID, teacherID, t0)
	for name, uid := range students {
		if name == "left" {
			continue
		}
		mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1, $2, $3, $4)`, uuid.NewString(), clsID, uid, t0)
	}

	bOffPub, bOffUnpub, bOnline, asgnID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '离线已发', $3, $4, true, true, $5)`, bOffPub, teacherID, clsID, paperID, t0)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '离线未发', $3, $4, false, true, $5)`, bOffUnpub, teacherID, clsID, paperID, t0)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '在线批次', $3, $4, true, true, $5)`, bOnline, teacherID, clsID, paperID, t0)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1, $2, $3, $4, '在线作业', 'closed', $5, $5)`, asgnID, teacherID, clsID, bOnline, t0)

	const oldSVG = `<svg><rect width="1" height="1"/></svg>`
	seedStuMistake := func(mID, stuID, batchID, qrQID string) string {
		t.Helper()
		subID, qrID := uuid.NewString(), uuid.NewString()
		mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, $3, 'stu', '[]'::jsonb, 'done', $4, $4)`, subID, batchID, stuID, t0)
		mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'wrong', 0, 5, 'ok', $5)`, qrID, subID, pqID, qrQID, t0)
		mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_svg, figure_mode, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, '生错题', '题干', $6, 'image', $7, $7)`, mID, stuID, qrID, pqID, qTargetID, oldSVG, t0)
		return subID
	}

	mTeacher := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, figure_svg, figure_mode, created_at, updated_at) VALUES ($1, $2, $3, $4, '师错题', '题干', $5, 'image', $6, $6)`, mTeacher, teacherID, pqID, qTargetID, oldSVG, t0)

	mDetached := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, figure_svg, figure_mode, created_at, updated_at) VALUES ($1, $2, NULL, $3, $4, '脱钩错题', '题干', $5, 'image', $6, $6)`, mDetached, students["detached"], pqID, qTargetID, oldSVG, t0)

	mRebound := uuid.NewString()
	seedStuMistake(mRebound, students["rebound"], bOffPub, qOldID)

	mLeft := uuid.NewString()
	seedStuMistake(mLeft, students["left"], bOffPub, qTargetID)

	mUnret := uuid.NewString()
	subUnret := seedStuMistake(mUnret, students["unreturned"], bOnline, qTargetID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES ($1, $2, $3, $4, 'graded', $5, $5)`, uuid.NewString(), asgnID, students["unreturned"], subUnret, t0)

	mResub := uuid.NewString()
	_ = seedStuMistake(mResub, students["resub"], bOnline, qTargetID)
	subNew := uuid.NewString()
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, $3, 'stu-v2', '[]'::jsonb, 'done', $4, $4)`, subNew, bOnline, students["resub"], t0)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES ($1, $2, $3, $4, 'returned', $5, $5, $5)`, uuid.NewString(), asgnID, students["resub"], subNew, t0)

	mUnpub := uuid.NewString()
	seedStuMistake(mUnpub, students["unpub"], bOffUnpub, qTargetID)

	mOnlineOK := uuid.NewString()
	subOK := seedStuMistake(mOnlineOK, students["online_ok"], bOnline, qTargetID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES ($1, $2, $3, $4, 'returned', $5, $5, $5)`, uuid.NewString(), asgnID, students["online_ok"], subOK, t0)

	mOffOK := uuid.NewString()
	seedStuMistake(mOffOK, students["off_ok"], bOffPub, qTargetID)

	pyClient, _ := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw),
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "teacher", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })

	req := httptest.NewRequest(http.MethodPost, "/api/papers/"+paperID+"/questions/"+pqID+"/redraw-figure", strings.NewReader(`{"figureKind":"geometry"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("redraw-figure failed: %d %s", rec.Code, rec.Body.String())
	}

	var savedQSVG *string
	if err := h.Pool.QueryRow(ctx, `SELECT figure_svg FROM questions WHERE id = $1`, qTargetID).Scan(&savedQSVG); err != nil || derefTrim(savedQSVG) == "" {
		t.Fatalf("expected sanitized SVG on redrawn question, got %q err=%v", derefTrim(savedQSVG), err)
	}
	wantSyncedSVG := derefTrim(savedQSVG)

	assertFig := func(label, id, wantSVG, wantMode string) {
		t.Helper()
		var gotSVG *string
		var gotMode string
		if err := h.Pool.QueryRow(ctx, `SELECT figure_svg, figure_mode FROM mistakes WHERE id = $1`, id).Scan(&gotSVG, &gotMode); err != nil {
			t.Fatalf("query %s: %v", label, err)
		}
		if derefTrim(gotSVG) != wantSVG || gotMode != wantMode {
			t.Fatalf("%s mismatch: got svg=%q mode=%q, want svg=%q mode=%q", label, derefTrim(gotSVG), gotMode, wantSVG, wantMode)
		}
	}

	assertFig("teacher own", mTeacher, wantSyncedSVG, "svg")
	assertFig("detached student", mDetached, oldSVG, "image")
	assertFig("rebound historical student", mRebound, oldSVG, "image")
	assertFig("ex-class student", mLeft, oldSVG, "image")
	assertFig("online unreturned student", mUnret, oldSVG, "image")
	assertFig("online resubmitted student", mResub, oldSVG, "image")
	assertFig("offline unpublished student", mUnpub, oldSVG, "image")
	assertFig("online returned student", mOnlineOK, wantSyncedSVG, "svg")
	assertFig("offline published student", mOffOK, wantSyncedSVG, "svg")

	// Also verify pool-level redraw endpoint (/api/questions/{id}/redraw-figure) enforces the identical guards.
	reqPool := httptest.NewRequest(http.MethodPost, "/api/questions/"+qTargetID+"/redraw-figure", strings.NewReader(`{"figureKind":"geometry"}`))
	reqPool.Header.Set("Content-Type", "application/json")
	recPool := httptest.NewRecorder()
	router.ServeHTTP(recPool, reqPool)
	if recPool.Code != http.StatusOK {
		t.Fatalf("pool redraw-figure failed: %d %s", recPool.Code, recPool.Body.String())
	}
	assertFig("pool redraw teacher own", mTeacher, wantSyncedSVG, "svg")
	assertFig("pool redraw detached student", mDetached, oldSVG, "image")
	assertFig("pool redraw rebound historical student", mRebound, oldSVG, "image")
	assertFig("pool redraw ex-class student", mLeft, oldSVG, "image")
	assertFig("pool redraw online unreturned student", mUnret, oldSVG, "image")
	assertFig("pool redraw online resubmitted student", mResub, oldSVG, "image")
	assertFig("pool redraw offline unpublished student", mUnpub, oldSVG, "image")
	assertFig("pool redraw online returned student", mOnlineOK, wantSyncedSVG, "svg")
	assertFig("pool redraw offline published student", mOffOK, wantSyncedSVG, "svg")
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon32_WorkerExtractPersistPoolStatusGatesPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	teacherID := uuid.NewString()
	paperID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := h.Pool.Exec(ctx, `INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at) VALUES ($1, 'c32_t', 'teacher', 'hash', 1, false, '{}'::jsonb, $2)`, teacherID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at) VALUES ($1, $2, '提取准入测试卷', '数学', '[]'::jsonb, '[{"key":"ans.pdf","mime":"application/pdf","name":"ans.pdf","bytes":10}]'::jsonb, 1, 'extracting', '', 'library', $3, $3)`, paperID, teacherID, now); err != nil {
		t.Fatal(err)
	}

	validSVG := `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>`
	rows := []ExtractedQuestionRow{
		{No: "1", Kind: "written", MaxScore: 5, StemLatex: "第 1 题", AnswerLatex: "1", AnswerSource: "official", FigureKind: "none"},
		{
			No: "2", Kind: "written", MaxScore: 10, StemLatex: "综合解答题", AnswerSource: "official", FigureKind: "none",
			Parts: []figures.QuestionPart{{ID: "p1", PartNo: "(1)", Kind: "written", MaxScore: 5, StemLatex: "(1)"}},
		},
		// Stage-2 timeout: geometry with no SVG and empty verification status
		{No: "3", Kind: "written", MaxScore: 5, StemLatex: "如图，求三角形面积", AnswerLatex: "6", AnswerSource: "official", FigureKind: "geometry"},
		// Part vector missing SVG
		{
			No: "4", Kind: "written", MaxScore: 8, StemLatex: "函数综合题", AnswerSource: "official", FigureKind: "none",
			Parts:       []figures.QuestionPart{{ID: "p1", PartNo: "(1)", Kind: "written", MaxScore: 8, StemLatex: "画出函数图像", FigureKind: "function_plot"}},
			PartFigures: []ExtractedPartFigureMeta{{PartID: "p1", PartNo: "(1)", FigureKind: "function_plot"}},
		},
		// Option vector missing SVG despite non-empty contentLatex
		{
			No: "5", Kind: "choice", MaxScore: 3, StemLatex: "下列电路图正确的是", AnswerLatex: "A", AnswerSource: "official", FigureKind: "circuit",
			StructuredOptions: []figures.StructuredOption{{Key: "A", ContentLatex: "图A"}, {Key: "B", ContentLatex: "图B"}},
			OptionFigures:     []ExtractedOptionFigureMeta{{OptionKey: "A", FigureKind: "circuit"}},
		},
		// in_stem_figure with no valid figure
		{No: "6", Kind: "choice", MaxScore: 3, StemLatex: "看图选出正确选项", OptionLayout: "in_stem_figure", AnswerLatex: "B", AnswerSource: "official", FigureKind: "none"},
		// Answer conflict -> candidate
		{No: "7", Kind: "written", MaxScore: 5, StemLatex: "解方程 $2x=10$", AnswerLatex: "5", AnalysisLatex: "推导过程", AnswerSource: "official", AnswerConflict: true, FigureKind: "none"},
		// Unresolved warning marker in top-level analysis -> candidate
		{No: "8", Kind: "written", MaxScore: 5, StemLatex: "解方程 $3x=12$", AnswerLatex: "4", AnalysisLatex: "推导[冲突待核]", AnswerSource: "official", FigureKind: "none"},
		// Unresolved sandbox warning in part analysis -> candidate
		{
			No: "9", Kind: "written", MaxScore: 6, StemLatex: "几何证明题", AnswerSource: "official", FigureKind: "none",
			Parts: []figures.QuestionPart{{ID: "p1", PartNo: "(1)", Kind: "written", MaxScore: 6, StemLatex: "证明全等", AnalysisLatex: "步骤[未经数值沙箱验证]"}},
		},
		// AI generated -> candidate
		{No: "10", Kind: "written", MaxScore: 5, StemLatex: "解方程 $4x=20$", AnswerLatex: "5", AnswerSource: "ai_generated", FigureKind: "none"},
		// Official geometry with unreviewed AI SVG -> stays candidate until teacher reviews SVG!
		{No: "11", Kind: "written", MaxScore: 6, StemLatex: "如图，求圆面积", AnswerLatex: "9\\pi", AnalysisLatex: "半径3", AnswerSource: "official", FigureKind: "geometry", FigureSvg: &validSVG, FigureMode: "svg"},
		// Clean official no-figure question -> verified
		{No: "12", Kind: "written", MaxScore: 5, StemLatex: "计算 $3^2 + 4^2$", AnswerLatex: "25", AnalysisLatex: "9+16=25", AnswerSource: "official", FigureKind: "none"},
	}

	worker := &ExtractPaperWorker{Pool: h.Pool, Store: store}
	claimed := sqlcgen.Paper{ID: paperID, OwnerID: teacherID, SourceKind: "library"}
	if _, n, err := worker.persistExtractedPaperTx(ctx, claimed, "", "", nil, rows, cropBundle{
		StemByIdx:            map[int]croppedFigureAsset{},
		PartByIdx:            map[int]map[string]croppedFigureAsset{},
		OptByIdx:             map[int]map[string]croppedFigureAsset{},
		AutoSplitLayoutByIdx: map[int]string{},
	}); err != nil || n != len(rows) {
		t.Fatalf("persistExtractedPaperTx failed: n=%d err=%v", n, err)
	}

	want := map[string]string{
		"1":  "incomplete",
		"2":  "incomplete",
		"3":  "incomplete",
		"4":  "incomplete",
		"5":  "incomplete",
		"6":  "incomplete",
		"7":  "candidate",
		"8":  "candidate",
		"9":  "candidate",
		"10": "candidate",
		"11": "candidate",
		"12": "verified",
	}
	qRows, err := h.Pool.Query(ctx, `SELECT pi.no, q.pool_status FROM paper_items pi JOIN questions q ON q.id = pi.question_id WHERE pi.paper_id = $1`, paperID)
	if err != nil {
		t.Fatal(err)
	}
	defer qRows.Close()
	gotCount := 0
	for qRows.Next() {
		var no, status string
		if err := qRows.Scan(&no, &status); err != nil {
			t.Fatal(err)
		}
		gotCount++
		if status != want[no] {
			t.Fatalf("Q%s pool_status=%q, want %q", no, status, want[no])
		}
	}
	if gotCount != len(want) {
		t.Fatalf("expected %d rows, got %d", len(want), gotCount)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon42_ImportDocxPromptTemplateOmittedVsExplicitNullPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()

	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var capturedBodies []string
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		capturedBodies = append(capturedBodies, string(raw))
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		args := `{"questions":[{"no":"1","kind":"written","maxScore":5,"stemLatex":"求解方程 $5x=25$","answerLatex":"5","analysisLatex":"除5"}]}`
		quoted, _ := json.Marshal(args)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
	}))
	defer llmSrv.Close()

	teacherID, providerID := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	customTplID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	const customSentinel = "CARBON42_CUSTOM_EXTRACT_PROMPT_SENTINEL"
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO prompt_templates (id, owner_id, scope, name, description, body, created_at, updated_at)
		 VALUES ($1, $2, $3, '自定义拆题模板', '', $4, $5, $5)`,
		customTplID, teacherID, prompts.ScopeExtractPaper, customSentinel, now,
	); err != nil {
		t.Fatal(err)
	}
	prefs, _ := json.Marshal(map[string]any{
		"providerId":             providerID,
		"defaultExtractPromptId": customTplID,
	})
	if _, err := h.Pool.Exec(ctx, `UPDATE users SET prefs = $2 WHERE id = $1`, teacherID, prefs); err != nil {
		t.Fatal(err)
	}

	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: store, Engine: agent.NewReActEngine(gw),
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "teacher", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })

	docXML := `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>1. 求解方程 5x=25</w:t></w:r></w:p></w:body></w:document>`
	docxB64 := base64.StdEncoding.EncodeToString(buildTestDocx(t, map[string][]byte{"word/document.xml": []byte(docXML)}))

	callImport := func(payload map[string]any) (paperID string, promptID *string, llmBody string) {
		t.Helper()
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/api/papers/import-docx", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("import-docx failed: %d %s", rec.Code, rec.Body.String())
		}
		var resp struct {
			Paper struct {
				ID               string  `json:"id"`
				PromptTemplateID *string `json:"promptTemplateId"`
			} `json:"paper"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		mu.Lock()
		last := capturedBodies[len(capturedBodies)-1]
		mu.Unlock()
		return resp.Paper.ID, resp.Paper.PromptTemplateID, last
	}

	// 1. Omitted promptTemplateId -> falls back to user's defaultExtractPromptId!
	pidOmit, tplOmit, bodyOmit := callImport(map[string]any{
		"title":   "省略模板导入",
		"subject": "数学",
		"docx":    map[string]any{"name": "a.docx", "data": docxB64},
		"useAi":   true,
	})
	if tplOmit == nil || *tplOmit != customTplID || !strings.Contains(bodyOmit, customSentinel) {
		t.Fatalf("omitted promptTemplateId should fallback to user default %s, got id=%v hasSentinel=%v", customTplID, tplOmit, strings.Contains(bodyOmit, customSentinel))
	}
	var dbOmit *string
	_ = h.Pool.QueryRow(ctx, `SELECT prompt_template_id FROM papers WHERE id = $1`, pidOmit).Scan(&dbOmit)
	if dbOmit == nil || *dbOmit != customTplID {
		t.Fatalf("DB prompt_template_id for omitted want %s, got %v", customTplID, dbOmit)
	}

	// 2. Explicit "promptTemplateId": null -> stays nil (uses system built-in prompt, NOT custom default)!
	pidNull, tplNull, bodyNull := callImport(map[string]any{
		"title":            "显式null导入",
		"subject":          "数学",
		"docx":             map[string]any{"name": "b.docx", "data": docxB64},
		"useAi":            true,
		"promptTemplateId": nil,
	})
	if tplNull != nil || strings.Contains(bodyNull, customSentinel) {
		t.Fatalf("explicit promptTemplateId=null must keep nil & skip custom default, got id=%v hasSentinel=%v", tplNull, strings.Contains(bodyNull, customSentinel))
	}
	var dbNull *string
	_ = h.Pool.QueryRow(ctx, `SELECT prompt_template_id FROM papers WHERE id = $1`, pidNull).Scan(&dbNull)
	if dbNull != nil {
		t.Fatalf("DB prompt_template_id for explicit null want nil, got %q", *dbNull)
	}
}
