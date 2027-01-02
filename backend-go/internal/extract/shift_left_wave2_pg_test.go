package extract

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestShiftLeftWave2_MergeNormalizationProofsDocxAndScoreConservation(t *testing.T) {
	// 1. LaTeX / CJK spacing, punctuation, \dfrac, and degree normalization eliminate false conflicts.
	if normalizeAnswerForCompare("作线段 $AB$ 的垂直平分线") != normalizeAnswerForCompare("作线段$AB$的垂直平分线") {
		t.Fatalf("expected CJK+$AB$ spacing variants equal: %q vs %q",
			normalizeAnswerForCompare("作线段 $AB$ 的垂直平分线"),
			normalizeAnswerForCompare("作线段$AB$的垂直平分线"))
	}
	if normalizeAnswerForCompare(`$\dfrac{1}{2}$，$60^\circ$`) != normalizeAnswerForCompare(`\frac{1}{2},60^{\circ}`) {
		t.Fatalf("expected dfrac/degree/punctuation normalization equal")
	}

	// 2. Construction / long proof prose wording differences MUST NOT set AnswerConflict=true.
	p1 := ExtractedQuestionRow{
		No: "18", Kind: "written", AnswerSource: "ai_generated", AnswerEvidencePages: []int{3},
		AnswerLatex:   "以点 $A$、$B$ 为圆心作弧交于 $M$、$N$，连接 $MN$ 即为线段 $AB$ 的垂直平分线。",
		AnalysisLatex: "利用尺规作垂直平分线。",
	}
	p2 := ExtractedQuestionRow{
		No: "18", Kind: "written", AnswerSource: "ai_generated", AnswerEvidencePages: []int{4},
		AnswerLatex:   "分别以 $A$ 和 $B$ 为圆心，大于 $\\frac{1}{2}AB$ 长为半径画弧交于两点，过这两点作直线即得垂直平分线。",
		AnalysisLatex: "详细作图步骤说明与几何依据。",
	}
	mergedProof := MergeExtractedQuestions(p1, p2)
	if mergedProof.AnswerConflict || len(mergedProof.MergeDiagnostics) != 0 {
		t.Fatalf("proof/construction wording variation must not flag false conflict: conflict=%v diags=%+v",
			mergedProof.AnswerConflict, mergedProof.MergeDiagnostics)
	}
	if !strings.Contains(mergedProof.AnalysisLatex, "详细作图步骤") {
		t.Fatalf("expected fuller atomic bundle kept for proof wording diff, got %q", mergedProof.AnalysisLatex)
	}

	// 3. Genuine short-answer conflict records structured MergeDiagnostics (stem & part(1)).
	s1 := ExtractedQuestionRow{
		No: "5", Kind: "fill", AnswerSource: "ai_generated", AnswerEvidencePages: []int{2},
		AnswerLatex: "$x = 2$", AnalysisLatex: "推导一",
		Parts: []figures.QuestionPart{{ID: "p1", PartNo: "(1)", Kind: "fill", AnswerLatex: "3", AnalysisLatex: "小问一"}},
	}
	s2 := ExtractedQuestionRow{
		No: "5", Kind: "fill", AnswerSource: "ai_generated", AnswerEvidencePages: []int{3},
		AnswerLatex: "$x = -2$", AnalysisLatex: "推导二",
		Parts: []figures.QuestionPart{{ID: "p1", PartNo: "(1)", Kind: "fill", AnswerLatex: "4", AnalysisLatex: "小问二"}},
	}
	mergedShort := MergeExtractedQuestions(s1, s2)
	if !mergedShort.AnswerConflict || len(mergedShort.MergeDiagnostics) < 2 {
		t.Fatalf("short answer conflict must flag AnswerConflict & structured diagnostics, got conflict=%v diags=%+v",
			mergedShort.AnswerConflict, mergedShort.MergeDiagnostics)
	}

	// 4. docx_merge boundary duplicate detects same-rank short-answer conflicts instead of silently dropping!
	dx1 := PreparedDocxQuestion{No: "9", Kind: "choice", AnswerLatex: "A", AnalysisLatex: "选A", AnswerSource: "ai_generated"}
	dx2 := PreparedDocxQuestion{No: "9", Kind: "choice", AnswerLatex: "C", AnalysisLatex: "选C", AnswerSource: "ai_generated"}
	dxMerged := mergeDocxBoundaryDuplicate(dx1, dx2)
	if !dxMerged.AnswerConflict || len(dxMerged.MergeDiagnostics) == 0 {
		t.Fatalf("docx boundary merge must detect same-rank short-answer conflict: %+v", dxMerged)
	}

	// 5. Score conservation reconciles rubric sum & composite parts sum and records diagnostics.
	rowScore := ExtractedQuestionRow{
		No: "20", Kind: "written", MaxScore: 12,
		Parts: []figures.QuestionPart{
			{ID: "p1", PartNo: "(1)", Kind: "written", MaxScore: 4, Rubric: json.RawMessage(`[{"id":"r1","step":"s1","points":1,"rule":""},{"id":"r2","step":"s2","points":1,"rule":""}]`)},
			{ID: "p2", PartNo: "(2)", Kind: "written", MaxScore: 6},
		},
		Rubric: []map[string]any{{"id": "t1", "step": "a", "points": 3.0}, {"id": "t2", "step": "b", "points": 3.0}},
	}
	ReconcileExtractedScoreConservation(&rowScore)
	if math.Abs(rowScore.MaxScore-10.0) > 1e-3 {
		t.Fatalf("composite parent maxScore should reconcile to parts sum 10, got %v", rowScore.MaxScore)
	}
	var rubSum float64
	for _, item := range rowScore.Rubric {
		rubSum += extractFinitePoints(item["points"])
	}
	if math.Abs(rubSum-10.0) > 1e-3 {
		t.Fatalf("top rubric sum should reconcile to 10, got %v", rubSum)
	}
	if len(rowScore.MergeDiagnostics) < 3 {
		t.Fatalf("expected composite + part rubric + top rubric diagnostics, got %+v", rowScore.MergeDiagnostics)
	}

	// 6. Shift-left AI choice check + math witness falsification.
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/math/verify" {
			_, _ = w.Write([]byte(`{"equivalent":false,"reason":"5 != 4"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer pySrv.Close()
	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	checkRows := []ExtractedQuestionRow{
		{
			No: "1", Kind: "choice", AnswerSource: "ai_generated", AnswerLatex: "invalid",
			StructuredOptions: []figures.StructuredOption{{Key: "A"}, {Key: "B"}, {Key: "C"}, {Key: "D"}},
		},
		{
			No: "2", Kind: "fill", AnswerSource: "ai_generated", AnswerLatex: "$5$", AnalysisLatex: "计算得 $2+2=4$，故最终答案为 $4$。",
		},
	}
	VerifyExtractedQuestionsShiftLeft(context.Background(), pyClient, checkRows)
	if !checkRows[0].AnswerConflict {
		t.Fatalf("invalid ai_generated choice answer must flag AnswerConflict")
	}
	if checkRows[1].MathWitnessStatus != "falsified" || !checkRows[1].AnswerConflict {
		t.Fatalf("falsified math self-consistency must set falsified+AnswerConflict, got mw=%q conflict=%v",
			checkRows[1].MathWitnessStatus, checkRows[1].AnswerConflict)
	}
}

type hookStore struct {
	storage.Store
	onPut func(ctx context.Context, key string) error
}

func (s *hookStore) Put(ctx context.Context, key string, data []byte) error {
	if s.onPut != nil {
		if err := s.onPut(ctx, key); err != nil {
			return err
		}
	}
	return s.Store.Put(ctx, key, data)
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestShiftLeftWave2_PersistNoAnalysisPollutionLockFreePublishAndTerminalGuardsPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	baseStore, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Millisecond)
	teacherID := uuid.NewString()
	paperID := uuid.NewString()
	runID, procToken := "run-sl2", "tok-sl2"
	if _, err := h.Pool.Exec(ctx, `INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at) VALUES ($1, 'sl2_t', 'teacher', 'hash', 1, false, '{}'::jsonb, $2)`, teacherID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, extract_run_id, extract_token, created_at, updated_at) VALUES ($1, $2, '锁外发布测试卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'extracting', '', 'library', $3, $4, $5, $5)`, paperID, teacherID, runID, procToken, now); err != nil {
		t.Fatal(err)
	}

	workKey := "papers/" + paperID + "/pages/runs/" + procToken + "/page-1-full.jpg"
	canonKey := assets.PageKey("paper", paperID, 1, "full")
	if err := baseStore.Put(ctx, workKey, []byte("fake-jpg")); err != nil {
		t.Fatal(err)
	}

	// 1. Verify publishCanonicalPagesFromRun runs OUTSIDE LockPaperByID:
	//    on Store.Put(canonKey), another PG connection MUST acquire FOR UPDATE NOWAIT on papers row!
	sawCanonPut := false
	store := &hookStore{
		Store: baseStore,
		onPut: func(pctx context.Context, key string) error {
			if key != canonKey {
				return nil
			}
			sawCanonPut = true
			tx, err := h.Pool.Begin(pctx)
			if err != nil {
				return err
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			var id string
			if err := tx.QueryRow(pctx, `SELECT id FROM papers WHERE id = $1 FOR UPDATE NOWAIT`, paperID).Scan(&id); err != nil {
				return errors.New("papers row was locked during canonical page Store.Put: " + err.Error())
			}
			return nil
		},
	}

	conflictRow := ExtractedQuestionRow{
		No: "1", Kind: "fill", MaxScore: 4, StemLatex: "求解 $x^2 = 4$",
		AnswerLatex: "2", AnalysisLatex: "正常解析文本", AnswerSource: "ai_generated",
		AnswerConflict: true, AnswerConflictNote: "多窗口同级别(ai_generated)答案冲突待核：保留「2」",
		MergeDiagnostics: []MergeDiagnostic{{Scope: "stem", Kind: "answer_conflict", Kept: "2", Candidate: "-2", Pages: []int{2}}},
		FigureKind:       "none",
	}
	worker := &ExtractPaperWorker{Pool: h.Pool, Store: store}
	claimed := sqlcgen.Paper{ID: paperID, OwnerID: teacherID, SourceKind: "library", Subject: "数学"}
	pages := []renderedPageAsset{{
		PageIndex: 1, SourceFileIndex: 0, SourcePageNo: 1, WidthPx: 100, HeightPx: 100,
		FullImageKey: canonKey, PreviewImageKey: canonKey, WorkFullKey: workKey, WorkPreviewKey: workKey,
	}}
	if _, _, err := worker.persistExtractedPaperTx(ctx, claimed, runID, procToken, pages, []ExtractedQuestionRow{conflictRow}, cropBundle{
		StemByIdx: map[int]croppedFigureAsset{}, PartByIdx: map[int]map[string]croppedFigureAsset{},
		OptByIdx: map[int]map[string]croppedFigureAsset{}, AutoSplitLayoutByIdx: map[int]string{},
	}); err != nil {
		t.Fatalf("persistExtractedPaperTx failed: %v", err)
	}
	if !sawCanonPut {
		t.Fatalf("expected canonical page Put hook to fire")
	}

	// Verify ZERO machine log pollution in analysis_latex, while has_answer_conflict=true & merge_diagnostics persisted!
	var gotAna, gotDiag, gotPoolStatus string
	var gotConflict bool
	if err := h.Pool.QueryRow(ctx, `
		SELECT q.analysis_latex, q.has_answer_conflict, q.merge_diagnostics::text, q.pool_status
		FROM paper_items pi JOIN questions q ON q.id = pi.question_id
		WHERE pi.paper_id = $1 AND pi.no = '1'`, paperID,
	).Scan(&gotAna, &gotConflict, &gotDiag, &gotPoolStatus); err != nil {
		t.Fatal(err)
	}
	if gotAna != "正常解析文本" || strings.Contains(gotAna, "冲突待核") || strings.Contains(gotAna, "多窗口") {
		t.Fatalf("analysis_latex polluted with conflict log: %q", gotAna)
	}
	if !gotConflict || !strings.Contains(gotDiag, `"answer_conflict"`) || gotPoolStatus != "candidate" {
		t.Fatalf("expected structured conflict metadata, got conflict=%v status=%q diag=%s", gotConflict, gotPoolStatus, gotDiag)
	}

	// 2. Terminal batch guard in ExtractPaperWorker: offline published=true paper MUST abort safely without overwrite!
	clsID, batchID := uuid.NewString(), uuid.NewString()
	if _, err := h.Pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, '一班', '620003', $3)`, clsID, teacherID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '已发布终态', $3, $4, true, false, $5)`, batchID, teacherID, clsID, paperID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE papers SET status = 'extracting', extract_run_id = 'run-term', extract_token = 'tok-term' WHERE id = $1`, paperID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := worker.persistExtractedPaperTx(ctx, claimed, "run-term", "tok-term", nil, []ExtractedQuestionRow{conflictRow}, cropBundle{}); !errors.Is(err, errExtractPaperTerminal) {
		t.Fatalf("expected errExtractPaperTerminal on published batch, got %v", err)
	}

	// 3. Redraw on verified diagram of a terminal batch MUST return 409 Conflict!
	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	qVerID, pqVerID := uuid.NewString(), uuid.NewString()
	const svgV = `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>`
	if _, err := h.Pool.Exec(ctx, `
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, figure_kind, figure_svg, reviewed_svg_hash, usage_count, created_at, updated_at)
		VALUES ($1, $2, 'verified', '数学', 'written', 5, '已审几何题', '10', 'teacher', 'geometry', $3, md5($3), 1, $4, $4)`,
		qVerID, teacherID, svgV, now,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `UPDATE papers SET status = 'done' WHERE id = $1`, paperID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, '2', 5, $5, $5)`, pqVerID, paperID, qVerID, teacherID, now); err != nil {
		t.Fatal(err)
	}
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: baseStore, Engine: agent.NewReActEngine(gw),
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "sl2_t", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })
	for _, path := range []string{
		"/api/questions/" + qVerID + "/redraw-figure",
		"/api/papers/" + paperID + "/questions/" + pqVerID + "/redraw-figure",
	} {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"figureKind":"geometry"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict {
			t.Fatalf("destructive redraw on terminal verified question (%s) want 409, got %d %s", path, rec.Code, rec.Body.String())
		}
	}
}
