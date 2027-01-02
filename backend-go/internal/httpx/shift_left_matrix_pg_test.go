package httpx_test

import (
	"archive/zip"
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestShiftLeft_ZeroLeakageAndTerminal409ContractMatrix(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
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

	cfg := &config.Config{
		PublicOrigin: testOrigin, CookieSecure: true, Brand: config.DefaultBrandConfig,
		StorageDriver: "local", LocalStorageDir: storeDir, WorkDir: workDir, PyToolsURL: pySrv.URL,
		KeyEncryptionKey: testEncKey, Port: 8091,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: cfg, Pool: pg.Pool, Box: box, Storage: store, PyTools: pyClient,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		httpx.CloseM2CHubs(srv)
		httpx.CloseM3BHubs(srv)
	})

	f := &apiFixture{t: t, pg: pg, cfg: cfg, box: box, server: srv}
	f.seedUser("t-sl", "teacher_shiftleft", "teacher", "TeacherPass!2026", false, time.Time{})
	f.seedUser("s-sl", "student_shiftleft", "student", "StudentPass!2026", false, time.Time{})
	tCookie := f.loginAs("teacher_shiftleft", "TeacherPass!2026")
	sCookie := f.loginAs("student_shiftleft", "StudentPass!2026")

	cls := decodeJSON[struct {
		ID   string `json:"id"`
		Code string `json:"code"`
	}](t, f.do(http.MethodPost, "/classes", map[string]any{"name": "左移契约一班"}, tCookie, nil))
	if r := f.do(http.MethodPost, "/student/classes/join", map[string]any{"classCode": cls.Code}, sCookie, nil); r.Code != http.StatusOK {
		t.Fatalf("student join: %d %s", r.Code, r.Body.String())
	}

	// --- Seed formal paper with 2 hazardous questions:
	// Q1: candidate + ai_generated composite question with top & part secrets
	// Q2: candidate + teacher answer_source BUT carrying unresolved [多窗口定锚答案冲突待核] & [几何答案未经数值沙箱验证] tags!
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, e := pg.Pool.Exec(ctx, sql, args...); e != nil {
			t.Fatalf("exec failed (%s): %v", sql, e)
		}
	}

	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-sl-1', 't-sl', '左移测试正式卷', '数学', '[]'::jsonb, 'done', 'extract', now(), now()),
		       ('p-sl-alt', 't-sl', '备用切换卷', '数学', '[]'::jsonb, 'done', 'extract', now(), now())`)

	q1Parts := `[{"id":"p1","partNo":"(1)","kind":"written","maxScore":4,"stemLatex":"求第一问","answerLatex":"SL_SECRET_UNVER_PART_ANS_11","analysisLatex":"SL_SECRET_UNVER_PART_ANA_12","rubric":[{"step":"列式","points":4,"criteria":"SL_SECRET_UNVER_PART_RUB_13"}]}]`
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, rubric, parts, answer_latex, analysis_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ('q-sl-unver', 't-sl', 'candidate', '数学', 'written', 4, '已知复合题一', '[]'::jsonb,
		        '[{"step":"总步骤","points":4,"criteria":"SL_SECRET_UNVER_TOP_RUB_03"}]'::jsonb, $1::jsonb,
		        'SL_SECRET_UNVER_TOP_ANS_01', 'SL_SECRET_UNVER_TOP_ANA_02', 'ai_generated', 'fp-sl-unver', now(), now())`, q1Parts)

	q2Parts := `[{"id":"p2","partNo":"(1)","kind":"written","maxScore":6,"stemLatex":"如图求证","answerLatex":"SL_WARN_PART_ANS_21","analysisLatex":"[几何答案未经数值沙箱验证] SL_WARN_GEOM_SECRET_22"}]`
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, rubric, parts, answer_latex, analysis_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ('q-sl-warn', 't-sl', 'candidate', '数学', 'written', 6, '如图在三角形ABC中', '[]'::jsonb,
		        '[]'::jsonb, $1::jsonb, 'SL_WARN_TOP_ANS_20', '[多窗口定锚答案冲突待核] SL_WARN_CONFLICT_SECRET_23',
		        'teacher', 'fp-sl-warn', now(), now())`, q2Parts)

	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pq-sl-1', 'p-sl-1', 'q-sl-unver', 't-sl', 0, '1', 4, now(), now()),
		       ('pq-sl-2', 'p-sl-1', 'q-sl-warn', 't-sl', 1, '2', 6, now(), now()),
		       ('pq-sl-alt-1', 'p-sl-alt', 'q-sl-unver', 't-sl', 0, '1', 4, now(), now())`)

	// Online returned assignment (show_answers = true on batch!) linked to p-sl-1 so student mistakes & assignment detail are active.
	mustExec(`INSERT INTO batches (id, owner_id, class_id, paper_id, title, published, show_answers, created_at)
		VALUES ('b-sl-online', 't-sl', $1, 'p-sl-1', '左移在线已发还作业', false, true, now())`, cls.ID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, attachments, allow_resubmit, status, created_at, updated_at)
		VALUES ('asgn-sl-1', 't-sl', $1, 'b-sl-online', '左移在线已发还作业', '', '[]'::jsonb, true, 'open', now(), now())`, cls.ID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, created_at, updated_at)
		VALUES ('sub-sl-online', 'b-sl-online', 's-sl', '学生左移', '[]'::jsonb, 1, 'done', 0, 10, 0, now(), now())`)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ('asub-sl-1', 'asgn-sl-1', 's-sl', 'sub-sl-online', '[]'::jsonb, '', 1, 'returned', '', now(), now(), now())`)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES
		('qr-sl-1', 'sub-sl-online', 'pq-sl-1', 'pq-sl-1', 'q-sl-unver', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 4, 'ok', 'stu_wrong_1', '错了', now()),
		('qr-sl-2', 'sub-sl-online', 'pq-sl-2', 'pq-sl-2', 'q-sl-warn', 1, '2', 1, '[1]'::jsonb, 'wrong', 0, 6, 'ok', 'stu_wrong_2', '错了', now())`)

	// Also seed a free direct-grading batch with draft_standard only + offline published=true!
	draftJSON := `{"status":"ready","updatedAt":"2027-01-02T00:00:00Z","questions":[{"no":"1","kind":"written","maxScore":5,"stemLatex":"自由直批题","answerLatex":"SL_SECRET_DRAFT_TOP_ANS_31","analysisLatex":"SL_SECRET_DRAFT_TOP_ANA_32","parts":[{"partNo":"(1)","maxScore":5,"answerLatex":"SL_SECRET_DRAFT_PART_ANS_33","analysisLatex":"SL_SECRET_DRAFT_PART_ANA_34"}]}]}`
	mustExec(`INSERT INTO batches (id, owner_id, class_id, title, published, show_answers, draft_standard, created_at)
		VALUES ('b-sl-pub', 't-sl', $1, '左移离线已发布批次', true, true, $2::jsonb, now())`, cls.ID, draftJSON)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, created_at, updated_at)
		VALUES ('sub-sl-pub', 'b-sl-pub', 's-sl', '学生左移离线', '[]'::jsonb, 1, 'done', 0, 5, 0, now(), now())`)
	mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-sl-3', 'sub-sl-pub', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 5, 'ok', 'stu_wrong_draft', '离线错解', now())`)

	// Seed student & teacher mistakes rows (even if legacy DB row had analysis_latex polluted, read/export must suppress it!).
	mustExec(`INSERT INTO mistakes (id, owner_id, question_id, paper_question_id, question_result_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, attempt_count, normalized_text, created_at, updated_at)
		VALUES
		('m-stu-1', 's-sl', 'q-sl-unver', 'pq-sl-1', 'qr-sl-1', '["qr-sl-1"]'::jsonb, '第1题', '已知复合题一', 'stu_wrong_1', 'SL_SECRET_UNVER_TOP_ANA_02', 1, '已知复合题一', now(), now()),
		('m-stu-2', 's-sl', 'q-sl-warn', 'pq-sl-2', 'qr-sl-2', '["qr-sl-2"]'::jsonb, '第2题', '如图在三角形ABC中', 'stu_wrong_2', '[多窗口定锚答案冲突待核] SL_WARN_CONFLICT_SECRET_23', 1, '如图在三角形abc中', now(), now()),
		('m-stu-3', 's-sl', NULL, NULL, 'qr-sl-3', '["qr-sl-3"]'::jsonb, '第1题', '自由直批题', 'stu_wrong_draft', 'SL_SECRET_DRAFT_TOP_ANA_32', 1, '自由直批题', now(), now()),
		('m-tea-1', 't-sl', 'q-sl-unver', 'pq-sl-1', 'qr-sl-1', '["qr-sl-1"]'::jsonb, '第1题', '已知复合题一', 'stu_wrong_1', 'SL_SECRET_UNVER_TOP_ANA_02', 1, '已知复合题一', now(), now()),
		('m-tea-2', 't-sl', 'q-sl-warn', 'pq-sl-2', 'qr-sl-2', '["qr-sl-2"]'::jsonb, '第2题', '如图在三角形ABC中', 'stu_wrong_2', '[多窗口定锚答案冲突待核] SL_WARN_CONFLICT_SECRET_23', 1, '如图在三角形abc中', now(), now())`)

	// =========================================================================
	// MATRIX 1: Cross-Endpoint Zero-Leakage Matrix (Unverified AI + Conflict/Geo Warning Tags + Free DraftStandard)
	// =========================================================================
	studentForbidden := []string{
		"SL_SECRET_UNVER_TOP_ANS_01", "SL_SECRET_UNVER_TOP_ANA_02", "SL_SECRET_UNVER_TOP_RUB_03",
		"SL_SECRET_UNVER_PART_ANS_11", "SL_SECRET_UNVER_PART_ANA_12", "SL_SECRET_UNVER_PART_RUB_13",
		"SL_WARN_GEOM_SECRET_22", "SL_WARN_CONFLICT_SECRET_23",
		"SL_SECRET_DRAFT_TOP_ANS_31", "SL_SECRET_DRAFT_TOP_ANA_32",
		"SL_SECRET_DRAFT_PART_ANS_33", "SL_SECRET_DRAFT_PART_ANA_34",
	}
	// Even on teacher-facing mistake/worksheet/remediation views, unverified AI analysis & unresolved warning tags MUST be suppressed!
	analysisForbiddenEverywhere := []string{
		"SL_SECRET_UNVER_TOP_ANA_02", "SL_SECRET_UNVER_PART_ANA_12",
		"SL_WARN_GEOM_SECRET_22", "SL_WARN_CONFLICT_SECRET_23",
		"SL_SECRET_DRAFT_TOP_ANA_32", "SL_SECRET_DRAFT_PART_ANA_34",
	}

	readZipOrBody := func(name string, raw []byte) string {
		t.Helper()
		if len(raw) >= 4 && string(raw[:2]) == "PK" {
			zr, zerr := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
			if zerr != nil {
				t.Fatalf("%s: invalid zip: %v", name, zerr)
			}
			var sb strings.Builder
			for _, zf := range zr.File {
				rc, oerr := zf.Open()
				if oerr != nil {
					t.Fatal(oerr)
				}
				b, _ := io.ReadAll(rc)
				_ = rc.Close()
				sb.Write(b)
				sb.WriteByte('\n')
			}
			return sb.String()
		}
		return string(raw)
	}

	type leakProbe struct {
		name      string
		method    string
		path      string
		body      any
		cookie    *http.Cookie
		forbidden []string
	}
	leakProbes := []leakProbe{
		{"student_mistakes_list", http.MethodGet, "/student/mistakes", nil, sCookie, studentForbidden},
		{"student_assignment_detail", http.MethodGet, "/student/assignments/asgn-sl-1", nil, sCookie, studentForbidden},
		{"student_mistakes_export_md", http.MethodPost, "/student/mistakes/export", map[string]any{"format": "markdown", "includeAnswers": true}, sCookie, studentForbidden},
		{"student_mistakes_export_tex", http.MethodPost, "/student/mistakes/export", map[string]any{"format": "latex", "includeAnswers": true}, sCookie, studentForbidden},
		{"teacher_mistakes_list", http.MethodGet, "/mistakes", nil, tCookie, studentForbidden},
		{"teacher_class_student_mistakes", http.MethodGet, "/classes/" + cls.ID + "/students/s-sl/mistakes", nil, tCookie, studentForbidden},
		{"worksheet_export_with_answers", http.MethodPost, "/exports/worksheet", map[string]any{"questionResultIds": []string{"qr-sl-1", "qr-sl-2", "qr-sl-3"}, "format": "md_zip", "includeAnswers": true}, tCookie, studentForbidden},
		{"worksheet_export_wrong_only", http.MethodPost, "/exports/worksheet", map[string]any{"questionResultIds": []string{"qr-sl-1", "qr-sl-2"}, "format": "md_zip", "includeAnswers": false, "includeStudentWrong": true}, tCookie, studentForbidden},
		{"batch_remediation_zip_online", http.MethodGet, "/batches/b-sl-online/export-mistakes.zip", nil, tCookie, studentForbidden},
		{"batch_remediation_zip_draft", http.MethodGet, "/batches/b-sl-pub/export-mistakes.zip", nil, tCookie, studentForbidden},
		{"paper_export_with_answers", http.MethodGet, "/papers/p-sl-1/export?format=markdown&includeAnswers=true", nil, tCookie, analysisForbiddenEverywhere},
	}

	for _, lp := range leakProbes {
		t.Run("zero_leak/"+lp.name, func(t *testing.T) {
			rec := f.do(lp.method, lp.path, lp.body, lp.cookie, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s returned status %d: %s", lp.name, rec.Code, rec.Body.String())
			}
			text := readZipOrBody(lp.name, rec.Body.Bytes())
			for _, secret := range lp.forbidden {
				if strings.Contains(text, secret) {
					t.Fatalf("LEAK DETECTED in %s: response contained forbidden unverified/conflicted token %q!\nPayload:\n%s", lp.name, secret, text)
				}
			}
		})
	}

	// =========================================================================
	// MATRIX 2: Terminal State Immutability & Verification Gate 409 Matrix
	// =========================================================================
	poolCreated := decodeJSON[struct {
		Question struct {
			ID string `json:"id"`
		} `json:"question"`
		QuestionVersion string `json:"questionVersion"`
	}](t, f.do(http.MethodPost, "/questions", map[string]any{
		"poolStatus": "verified", "subject": "数学", "kind": "written",
		"defaultMaxScore": 5, "stemLatex": "左移题库引用题：$1+1$", "answerLatex": "2", "answerSource": "teacher",
	}, tCookie, nil))

	type gate409Probe struct {
		name   string
		method string
		path   string
		body   any
	}
	probes409 := []gate409Probe{
		{"published_batch_link_paper", http.MethodPost, "/batches/b-sl-pub/link-paper", map[string]any{"paperId": "p-sl-alt"}},
		{"published_batch_run_submission", http.MethodPost, "/submissions/sub-sl-pub/run", map[string]any{}},
		{"published_batch_run_failed", http.MethodPost, "/batches/b-sl-pub/run", map[string]any{}},
		{"published_batch_calibrate", http.MethodPost, "/batches/b-sl-pub/calibrate-question", map[string]any{"questionNo": "1", "instructions": "严格"}},
		{"published_batch_promote_paper", http.MethodPost, "/batches/b-sl-pub/promote-paper", map[string]any{"fromDraft": true, "title": "固化卷"}},
		{"published_batch_regrade_result", http.MethodPost, "/results/qr-sl-3/regrade", map[string]any{}},
		{"published_batch_recheck_incomplete", http.MethodPost, "/submissions/sub-sl-pub/recheck", map[string]any{}},
		{"published_batch_solve_anchor", http.MethodPost, "/batches/b-sl-pub/solve-anchor", map[string]any{}},
		{"published_batch_patch_draft_standard", http.MethodPatch, "/batches/b-sl-pub/draft-standard", map[string]any{
			"questions": []map[string]any{{"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "x", "answerLatex": "1"}},
		}},
		{"published_batch_delete_draft_standard", http.MethodDelete, "/batches/b-sl-pub/draft-standard", nil},
		{"returned_online_link_paper", http.MethodPost, "/batches/b-sl-online/link-paper", map[string]any{"paperId": "p-sl-alt"}},
		{"returned_online_run_submission", http.MethodPost, "/submissions/sub-sl-online/run", map[string]any{}},
		{"returned_online_regrade_result", http.MethodPost, "/results/qr-sl-1/regrade", map[string]any{}},
		{"returned_online_recheck_incomplete", http.MethodPost, "/submissions/sub-sl-online/recheck", map[string]any{}},
		{"graded_paper_sort_questions", http.MethodPost, "/papers/p-sl-1/questions/sort", map[string]any{}},
		{"graded_paper_add_new_question", http.MethodPost, "/papers/p-sl-1/questions", map[string]any{
			"no": "99", "kind": "written", "maxScore": 5, "stemLatex": "新增题", "answerLatex": "1",
		}},
		{"graded_paper_add_pool_ref_question", http.MethodPost, "/papers/p-sl-1/questions", map[string]any{
			"questionId": poolCreated.Question.ID, "questionVersion": poolCreated.QuestionVersion, "no": "99", "maxScore": 5,
		}},
		{"graded_paper_split_question", http.MethodPost, "/papers/p-sl-1/questions/pq-sl-1/split", map[string]any{
			"parts": []map[string]any{
				{"no": "1(1)", "kind": "written", "maxScore": 2, "stemLatex": "拆一"},
				{"no": "1(2)", "kind": "written", "maxScore": 2, "stemLatex": "拆二"},
			},
		}},
		{"graded_paper_errata_change_max_score", http.MethodPatch, "/papers/p-sl-1/questions/pq-sl-1", map[string]any{
			"editMode": "errata", "maxScore": 10,
		}},
		{"graded_paper_errata_change_kind", http.MethodPatch, "/papers/p-sl-1/questions/pq-sl-1", map[string]any{
			"editMode": "errata", "kind": "fill",
		}},
		{"paper_confirm_answer_with_unresolved_conflict_tag", http.MethodPatch, "/papers/p-sl-1/questions/pq-sl-2", map[string]any{
			"editMode": "errata", "answerSource": "teacher",
		}},
		{"pool_verify_with_unresolved_conflict_tag", http.MethodPost, "/questions/q-sl-warn/verify", map[string]any{}},
		{"assemble_paper_with_unverified_candidate_question", http.MethodPost, "/papers/assemble", map[string]any{
			"title": "非法组卷", "subject": "数学", "items": []map[string]any{{"questionId": "q-sl-unver", "no": "1", "maxScore": 4}},
		}},
		{"stale_dismiss_anomalies_version_conflict", http.MethodPatch, "/submissions/sub-sl-pub", map[string]any{
			"dismissAnomalies": true, "expectedAnomaliesVersion": "stale-nonexistent-version",
		}},
	}

	for _, gp := range probes409 {
		t.Run("terminal_409/"+gp.name, func(t *testing.T) {
			rec := f.do(gp.method, gp.path, gp.body, tCookie, nil)
			if rec.Code != http.StatusConflict {
				t.Fatalf("%s: expected 409 Conflict, got %d: %s", gp.name, rec.Code, rec.Body.String())
			}
		})
	}
}
