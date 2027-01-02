package httpx_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestWave2_CrossModuleReadExportIsolation_StudentBudgetAntiOracle_AndAnomalyReturnE2E(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	t.Setenv("STUDENT_AI_DAILY_LIMIT", "3")

	workDir := t.TempDir()
	storeDir := t.TempDir()
	store, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatal(err)
	}
	validJPG := makeValidTestJPEG(t, 96, 96)
	pySrv := newM3MockPyTools(workDir, validJPG)
	defer pySrv.Close()
	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer pyClient.Close()

	var capturedPrompts []string
	askStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		capturedPrompts = append(capturedPrompts, req.SystemPrompt)
		meta := agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-private-teacher", InputTokens: 60, OutputTokens: 20, CostUsd: 0.001}
		if req.PageLabelPrefix == "拍照搜题图片" {
			v, verr := req.Validate(map[string]any{"queryText": "二次函数 极值", "summary": "二次函数求最值"})
			return &agent.RunResult{Data: v, Meta: meta}, verr
		}
		// Model attempts to leak hidden choice answer "选C" AND return verdict="correct"!
		v, verr := req.Validate(map[string]any{
			"verdict":         "correct",
			"summary":         "思路合理，继续保持步骤完整。",
			"missingPoints":   []string{},
			"suggestMastered": true,
		})
		return &agent.RunResult{Data: v, Meta: meta}, verr
	}

	testNetOpts := netguard.Options{AllowLoopbackForTest: true}
	cfg := &config.Config{
		PublicOrigin: testOrigin, CookieSecure: true, Brand: config.DefaultBrandConfig,
		StorageDriver: "local", LocalStorageDir: storeDir, WorkDir: workDir, PyToolsURL: pySrv.URL, Port: 8089,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: cfg, Pool: pg.Pool, Box: box, Storage: store, PyTools: pyClient,
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM1ARoutesWithNetOpts(testNetOpts),
			httpx.MountM1BRoutes,
			httpx.MountM1CRoutes,
			httpx.MountM2CRoutes,
			httpx.MountM3ARoutesWithOptions(testNetOpts, grader.AskFunc(askStub)),
			httpx.MountM3BRoutes,
			httpx.MountM3CRoutes,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer httpx.CloseM2CHubs(srv)
	defer httpx.CloseM3BHubs(srv)

	f := &apiFixture{t: t, pg: pg, cfg: cfg, box: box, server: srv}
	f.seedUser("t-priv", "teacher_priv_w2", "teacher", "TeacherPass!2026", false, time.Time{})
	f.seedUser("s-w2", "student_w2", "student", "StudentPass!2026", false, time.Time{})
	tCookie := f.loginAs("teacher_priv_w2", "TeacherPass!2026")
	sCookie := f.loginAs("student_w2", "StudentPass!2026")

	// Private provider ONLY (shared = false) owned by teacher t-priv!
	encKey, _ := box.Seal("sk-private-only", "prov-priv-1")
	_, err = pg.Pool.Exec(ctx, `INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, input_cost, output_cost, created_at)
		VALUES ('prov-priv-1', 't-priv', 'TeacherPrivate', 'openai-completions', 'https://api.openai.com/v1', 'gpt-private-teacher', $1, false, 1.0, 2.0, now())`, encKey)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = pg.Pool.Exec(ctx, `UPDATE users SET prefs = '{"providerId":"prov-priv-1","embeddingMode":"local"}'::jsonb WHERE id = 't-priv'`)

	cls := decodeJSON[struct {
		ID   string `json:"id"`
		Code string `json:"code"`
	}](t, f.do(http.MethodPost, "/classes", map[string]any{"name": "初三私享渠道班"}, tCookie, nil))
	if r := f.do(http.MethodPost, "/student/classes/join", map[string]any{"classCode": cls.Code}, sCookie, nil); r.Code != http.StatusOK {
		t.Fatalf("join: %d %s", r.Code, r.Body.String())
	}

	// --- Part 1 (0422-P0-3): Real HTTP PATCH /api/submissions/:id {dismissAnomalies:true} unblocks POST /api/assignments/:id/return ---
	asgn1 := decodeJSON[struct {
		ID      string `json:"id"`
		BatchID string `json:"batchId"`
	}](t, f.do(http.MethodPost, "/assignments", map[string]any{
		"classId": cls.ID, "title": "跨层消警与解析隔离作业", "showAnswers": true,
	}, tCookie, nil))

	// Seed candidate + ai_generated question, draft_standard, settled wrong Q1, AND unsettled needs_review Q2!
	now := time.Now().UTC()
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec SQL: %v\n%s", err, sql)
		}
	}
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-cand', 't-priv', '草稿提取卷', '数学', '[]'::jsonb, 'done', 'draft', $1, $1)`, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, answer_latex, analysis_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ('q-cand-1', 't-priv', 'candidate', '数学', 'choice', 5, '下列正确的是', '["A. 1","B. 2","C. 3","D. 4"]'::jsonb, 'C', 'LEAK_CANDIDATE_AI_ANALYSIS_01', 'ai_generated', 'fp-cand-1', $1, $1),
		       ('q-cand-2', 't-priv', 'candidate', '数学', 'written', 5, '存疑第2题', '[]'::jsonb, '10', 'LEAK_CANDIDATE_AI_ANALYSIS_02', 'ai_generated', 'fp-cand-2', $1, $1)`, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pi-cand-1', 'p-cand', 'q-cand-1', 't-priv', 0, '1', 5, $1, $1),
		       ('pi-cand-2', 'p-cand', 'q-cand-2', 't-priv', 1, '2', 5, $1, $1)`, now)
	mustExec(`UPDATE batches SET paper_id = 'p-cand', draft_standard = '{"status":"ready","updatedAt":"2027-01-01T00:00:00Z","questions":[{"no":"1","kind":"choice","maxScore":5,"stemLatex":"下列正确的是","answerLatex":"C","analysisLatex":"LEAK_DRAFT_STD_ANALYSIS_01","rubric":[]}]}'::jsonb WHERE id = $1`, asgn1.BatchID)

	subID := "sub-w2-1"
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, grading_anomalies, created_at, updated_at)
		VALUES ($1, $2, 's-w2', 'student_w2', '[]'::jsonb, 1, 'done', 0, 10, 1, '[{"kind":"duplicate_question_no","questionNo":"1","detail":"重号"}]'::jsonb, $3, $3)`, subID, asgn1.BatchID, now)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, selected_option, comment, updated_at)
		VALUES ('qr-w2-1', $1, 'pi-cand-1', 'pi-cand-1', 'q-cand-1', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 5, 'ok', 'A', 'A', 'LEAK_QR_COMMENT_AS_ANALYSIS_77', $2),
		       ('qr-w2-2', $1, 'pi-cand-2', 'pi-cand-2', 'q-cand-2', 1, '2', 1, '[1]'::jsonb, 'wrong', 0, 5, 'needs_review', '8', NULL, '待人工复核题', $2)`, subID, now)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, updated_at)
		VALUES ('asub-w2-1', $1, 's-w2', $2, '[]'::jsonb, '', 1, 'graded', '', $3, $3)`, asgn1.ID, subID, now)

	// Settle qr-w2-2 to correct so only grading_anomalies blocks return; verify return is blocked, then dismiss via HTTP PATCH!
	if r := f.do(http.MethodPatch, "/results/qr-w2-2", map[string]any{"score": 5, "verdict": "correct"}, tCookie, nil); r.Code != http.StatusOK {
		t.Fatalf("patch qr-w2-2: %d %s", r.Code, r.Body.String())
	}
	retBlocked := f.do(http.MethodPost, "/assignments/"+asgn1.ID+"/return", map[string]any{}, tCookie, nil)
	if strings.Contains(retBlocked.Body.String(), `"s-w2"`) && strings.Contains(retBlocked.Body.String(), `"returnedIds":["s-w2"]`) {
		t.Fatalf("expected return blocked while grading_anomalies active: %s", retBlocked.Body.String())
	}
	// Verify versioned dismissal: A -> B stale version returns 409 and keeps return blocked; latest version B unblocks return!
	subViewA := decodeJSON[struct {
		GradingAnomaliesVersion string `json:"gradingAnomaliesVersion"`
	}](t, f.do(http.MethodGet, "/submissions/"+subID, nil, tCookie, nil))
	if subViewA.GradingAnomaliesVersion == "" {
		t.Fatalf("expected non-empty gradingAnomaliesVersion for anomaly A")
	}
	// Replace anomaly A with same-count anomaly B before teacher confirms.
	mustExec(`UPDATE submissions SET grading_anomalies = '[{"kind":"unknown_question_no","questionNo":"99","detail":"越界B"}]'::jsonb WHERE id = $1`, subID)
	if rStale := f.do(http.MethodPatch, "/submissions/"+subID, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": subViewA.GradingAnomaliesVersion,
	}, tCookie, nil); rStale.Code != http.StatusConflict {
		t.Fatalf("stale anomaly dismissal must return 409, got %d %s", rStale.Code, rStale.Body.String())
	}
	retStillBlocked := f.do(http.MethodPost, "/assignments/"+asgn1.ID+"/return", map[string]any{}, tCookie, nil)
	if strings.Contains(retStillBlocked.Body.String(), `"returnedIds":["s-w2"]`) {
		t.Fatalf("expected return still blocked after stale 409 dismissal: %s", retStillBlocked.Body.String())
	}
	subViewB := decodeJSON[struct {
		GradingAnomaliesVersion string `json:"gradingAnomaliesVersion"`
	}](t, f.do(http.MethodGet, "/submissions/"+subID, nil, tCookie, nil))
	if subViewB.GradingAnomaliesVersion == "" || subViewB.GradingAnomaliesVersion == subViewA.GradingAnomaliesVersion {
		t.Fatalf("expected rotated version for anomaly B, got A=%q B=%q", subViewA.GradingAnomaliesVersion, subViewB.GradingAnomaliesVersion)
	}
	if r := f.do(http.MethodPatch, "/submissions/"+subID, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": subViewB.GradingAnomaliesVersion,
	}, tCookie, nil); r.Code != http.StatusOK {
		t.Fatalf("HTTP PATCH dismissAnomalies failed: %d %s", r.Code, r.Body.String())
	}
	retOK := f.do(http.MethodPost, "/assignments/"+asgn1.ID+"/return", map[string]any{}, tCookie, nil)
	if retOK.Code != http.StatusOK || !strings.Contains(retOK.Body.String(), `"returnedIds":["s-w2"]`) {
		t.Fatalf("expected return to succeed after HTTP dismissAnomalies: %d %s", retOK.Code, retOK.Body.String())
	}

	// --- Part 2 (0422-P0-1 & 0823-P1-1): Verify ALL read & export paths suppress unverified AI analysis & qr.comment ---
	// Add a second unreturned submission with needs_review Q2 to verify LoadBatchMistakePackage skips needs_review!
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, created_at, updated_at)
		VALUES ('sub-w2-unsettled', $1, '未核清李同学', '[]'::jsonb, 1, 'done', 0, 5, 1, now(), now())`, asgn1.BatchID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-w2-unsettled', 'sub-w2-unsettled', 'pi-cand-2', 'pi-cand-2', 'q-cand-2', 0, '2', 1, '[1]'::jsonb, 'wrong', 0, 5, 'needs_review', '0', '存疑未核', now())`)

	stuMistakesRec := f.do(http.MethodGet, "/student/mistakes", nil, sCookie, nil)
	clsMistakesRec := f.do(http.MethodGet, "/classes/"+cls.ID+"/students/s-w2/mistakes", nil, tCookie, nil)
	stuAsgnRec := f.do(http.MethodGet, "/student/assignments/"+asgn1.ID, nil, sCookie, nil)
	imgB64 := base64.StdEncoding.EncodeToString(validJPG)
	imgSearchRec := f.do(http.MethodPost, "/student/mistakes/search-by-image", map[string]any{
		"imageData": imgB64, "imageMime": "image/jpeg",
	}, sCookie, nil)
	if imgSearchRec.Code != http.StatusOK {
		t.Fatalf("0823-P1-1: student search-by-image failed with private teacher provider: %d %s", imgSearchRec.Code, imgSearchRec.Body.String())
	}

	for name, body := range map[string]string{
		"GET /student/mistakes":             stuMistakesRec.Body.String(),
		"GET /classes/:id/students/:id":     clsMistakesRec.Body.String(),
		"GET /student/assignments/:id":      stuAsgnRec.Body.String(),
		"POST /student/mistakes/search-img": imgSearchRec.Body.String(),
	} {
		for _, forbidden := range []string{"LEAK_CANDIDATE_AI_ANALYSIS_01", "LEAK_DRAFT_STD_ANALYSIS_01"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("0422-P0-1 / 0823-P1-1: %s leaked unverified AI analysis %q: %s", name, forbidden, body)
			}
		}
	}
	if strings.Contains(stuMistakesRec.Body.String(), "LEAK_QR_COMMENT_AS_ANALYSIS_77") ||
		strings.Contains(imgSearchRec.Body.String(), "LEAK_QR_COMMENT_AS_ANALYSIS_77") {
		t.Fatalf("0422-P0-1: student mistakes leaked qr.comment into analysisLatex: %s", stuMistakesRec.Body.String())
	}

	zipRec := f.do(http.MethodGet, "/batches/"+asgn1.BatchID+"/export-mistakes.zip", nil, tCookie, nil)
	if zipRec.Code != http.StatusOK {
		t.Fatalf("GET export-mistakes.zip: %d %s", zipRec.Code, zipRec.Body.String())
	}
	zr, err := zip.NewReader(bytes.NewReader(zipRec.Body.Bytes()), int64(zipRec.Body.Len()))
	if err != nil {
		t.Fatalf("unzip export-mistakes.zip: %v", err)
	}
	var allZipText strings.Builder
	for _, zf := range zr.File {
		allZipText.WriteString(zf.Name + "\n")
		rc, oerr := zf.Open()
		if oerr != nil {
			t.Fatal(oerr)
		}
		raw, _ := io.ReadAll(rc)
		_ = rc.Close()
		allZipText.Write(raw)
	}
	zipStr := allZipText.String()
	for _, forbidden := range []string{"LEAK_CANDIDATE_AI_ANALYSIS", "LEAK_DRAFT_STD_ANALYSIS", "存疑第2题", "未核清李同学"} {
		if strings.Contains(zipStr, forbidden) {
			t.Fatalf("0422-P0-1: export-mistakes.zip leaked %q!", forbidden)
		}
	}

	// --- Part 3 (0823-P1-1): showAnswers=false anti-oracle & StudentAIBudget 429 enforcement on student M3-A routes ---
	var stuMisList []struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(stuMistakesRec.Body.Bytes(), &stuMisList)
	if len(stuMisList) != 1 {
		t.Fatalf("expected 1 student mistake, got %s", stuMistakesRec.Body.String())
	}
	misID := stuMisList[0].ID
	if r := f.do(http.MethodPatch, "/assignments/"+asgn1.ID, map[string]any{"showAnswers": false}, tCookie, nil); r.Code != http.StatusOK {
		t.Fatalf("hide showAnswers: %d %s", r.Code, r.Body.String())
	}

	// 3a. Unsaved brute-force probe (saveCorrection: false) MUST return 403 Forbidden when showAnswers=false!
	probeRec := f.do(http.MethodPost, "/student/mistakes/"+misID+"/corrections/check", map[string]any{
		"answer": "C", "saveCorrection": false,
	}, sCookie, nil)
	if probeRec.Code != http.StatusForbidden {
		t.Fatalf("0823-P1-1: expected 403 on unsaved probe when showAnswers=false, got %d %s", probeRec.Code, probeRec.Body.String())
	}

	// 3b. Bare choice letter without explanation note or image MUST return 400 Bad Request!
	bareRec := f.do(http.MethodPost, "/student/mistakes/"+misID+"/corrections/check", map[string]any{
		"answer": "C",
	}, sCookie, nil)
	if bareRec.Code != http.StatusBadRequest {
		t.Fatalf("0823-P1-1: expected 400 on bare choice oracle attempt, got %d %s", bareRec.Code, bareRec.Body.String())
	}

	// 3c. Choice correction with derivation note succeeds via private teacher provider, never feeds unverified analysis into prompt,
	//     and masks verdict="correct" -> "partial" so it cannot act as a 4-try answer oracle! (Call #2 of 3 daily budget)
	explainedRec := f.do(http.MethodPost, "/student/mistakes/"+misID+"/corrections/check", map[string]any{
		"answer": "C", "note": "代入 x=1 与 x=2 检验排除 A、B 后得 3",
	}, sCookie, nil)
	if explainedRec.Code != http.StatusOK {
		t.Fatalf("0823-P1-1: explained correction check failed: %d %s", explainedRec.Code, explainedRec.Body.String())
	}
	if strings.Contains(explainedRec.Body.String(), `"verdict":"correct"`) {
		t.Fatalf("0823-P1-1: choice correction leaked verdict=correct oracle while showAnswers=false: %s", explainedRec.Body.String())
	}
	for _, sp := range capturedPrompts {
		if strings.Contains(sp, "LEAK_CANDIDATE_AI_ANALYSIS") || strings.Contains(sp, "LEAK_QR_COMMENT") {
			t.Fatalf("0823-P1-1: unverified AI analysis or qr.comment was injected into correction prompt: %s", sp)
		}
	}

	// 3d. Call #3 succeeds, Call #4 MUST hit STUDENT_AI_DAILY_CALL_LIMIT=3 -> 429 Too Many Requests!
	call3 := f.do(http.MethodPost, "/student/mistakes/search-by-image", map[string]any{
		"imageData": imgB64, "imageMime": "image/jpeg",
	}, sCookie, nil)
	if call3.Code != http.StatusOK {
		t.Fatalf("expected 3rd daily student AI call to succeed, got %d %s", call3.Code, call3.Body.String())
	}
	call4 := f.do(http.MethodPost, "/student/mistakes/search-by-image", map[string]any{
		"imageData": imgB64, "imageMime": "image/jpeg",
	}, sCookie, nil)
	if call4.Code != http.StatusTooManyRequests {
		t.Fatalf("0823-P1-1: expected 4th daily student AI call blocked with 429 by StudentAIBudget, got %d %s", call4.Code, call4.Body.String())
	}
}
