package exports_test

import (
	"bytes"
	"encoding/json"
	"image/color"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
)

func TestStudentAntiLeakageOptionPartMediaOrphanHistoryAndFallback(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 21, 9, 0, 0, 0, time.UTC)

	f.seedUser("t_al", "teacher_al", "teacher", "Passw0rd!23")
	f.seedUser("s_al", "student_al", "student", "Passw0rd!23")
	sCookie := f.loginAs("student_al", "Passw0rd!23")

	f.putAsset("crops/unret_opt_a.png", makePNGBytes(t, 40, 40, color.RGBA{220, 20, 20, 255}))
	f.putAsset("crops/unret_part_1.png", makePNGBytes(t, 40, 40, color.RGBA{220, 120, 20, 255}))
	f.putAsset("crops/unret_part_opt_a.png", makePNGBytes(t, 40, 40, color.RGBA{200, 50, 150, 255}))
	f.putAsset("crops/deleted_batch.png", makePNGBytes(t, 40, 40, color.RGBA{180, 180, 10, 255}))
	f.putAsset("crops/withdrawn_new.png", makePNGBytes(t, 40, 40, color.RGBA{255, 0, 0, 255}))
	f.putAsset("crops/visible_old.png", makePNGBytes(t, 40, 40, color.RGBA{10, 180, 90, 255}))

	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c_al', 't_al', '测试班', '654321', $1)`, now)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem_al', 'c_al', 's_al', $1)`, now)

	// 1. Unreturned exam question with option figureImageKey + part figureImageKey + part.structuredOptions figureImageKey
	unretOpts, _ := json.Marshal([]map[string]any{
		{"key": "A", "contentLatex": "选项A", "figureImageKey": "crops/unret_opt_a.png", "figureSvg": nil},
	})
	unretParts, _ := json.Marshal([]map[string]any{{
		"id": "up1", "partNo": "1", "kind": "choice", "maxScore": 5, "stemLatex": "小问1",
		"figureImageKey": "crops/unret_part_1.png", "figureSvg": nil, "optionLayout": "auto",
		"structuredOptions": []map[string]any{
			{"key": "A", "contentLatex": "子选项A", "figureImageKey": "crops/unret_part_opt_a.png", "figureSvg": nil},
		},
		"answerLatex": "A", "analysisLatex": "UNRET_PART_SECRET", "rubric": []any{},
	}})
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, structured_options, parts, answer_latex, analysis_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
		VALUES
		('q_unret_media', 't_al', 'verified', 'written', 10, '未发还图形题', $1::jsonb, $2::jsonb, 'SECRET_ANS', 'SECRET_ANA', 'illustration', 'crops/unret_opt_a.png', 'image', $3, $3),
		('q_merged',      't_al', 'verified', 'written', 10, '跨考归并原题', '[]'::jsonb, '[]'::jsonb, 'VISIBLE_OLD_ANS', 'VISIBLE_OLD_ANA', 'illustration', 'crops/visible_old.png', 'image', $3, $3)
	`, string(unretOpts), string(unretParts), now)

	f.mustExec(`
		INSERT INTO batches (id, owner_id, title, class_id, published, show_answers, created_at) VALUES
		('b_unpub',    't_al', '未发布批次', 'c_al', false, true, $1),
		('b_vis_old',  't_al', '旧已发还批次', 'c_al', true,  true, $1),
		('b_withdrawn','t_al', '新撤回批次', 'c_al', false, true, $1)
	`, now)
	f.mustExec(`
		INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		('sub_unpub',    'b_unpub',     's_al', '学生', '[]'::jsonb, 1, 'done', $1, $1),
		('sub_vis_old',  'b_vis_old',   's_al', '学生', '[]'::jsonb, 1, 'done', $1, $1),
		('sub_withdrawn','b_withdrawn', 's_al', '学生', '[]'::jsonb, 1, 'done', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr_unpub',    'sub_unpub',     'q_unret_media', 0, '1', 1, 'wrong', 0, 10, 'ok', '错解1', $1),
		('qr_vis_old',  'sub_vis_old',   'q_merged',      0, '1', 1, 'wrong', 0, 10, 'ok', '旧错解', $1),
		('qr_withdrawn','sub_withdrawn', 'q_merged',      0, '1', 1, 'wrong', 0, 10, 'ok', '新错解', $1)
	`, now)

	// Seed 3 critical mistake records:
	// (a) sm_unret_jsonb: points to unpublished batch with option/part figureImageKeys
	// (b) sm_orphan_hist: deleted free-grading batch (question_result_id=NULL, question_id=NULL, history_result_ids=["qr_deleted"])
	// (c) sm_fallback: current question_result_id is withdrawn batch (with withdrawn figure), history_result_ids has visible batch B
	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_image_key, history_result_ids, created_at, updated_at) VALUES
		('sm_unret_jsonb', 's_al', 'qr_unpub',     'q_unret_media', '未发还选项图', '未发还图形题', '错解1', 'SECRET_ANA', 'crops/unret_opt_a.png', '["qr_unpub"]'::jsonb, $1, $1),
		('sm_orphan_hist', 's_al', NULL,           NULL,            '已删直批错题', '自由直批题干', '直批错解', 'SECRET_DELETED_BATCH_ANALYSIS', 'crops/deleted_batch.png', '["qr_deleted"]'::jsonb, $1, $1),
		('sm_fallback',    's_al', 'qr_withdrawn', 'q_merged',      '跨考归并错题', '跨考归并原题', '新错解', 'NEW_ANALYSIS', 'crops/withdrawn_new.png', '["qr_vis_old","qr_withdrawn"]'::jsonb, $1, $1)
	`, now)

	// A. Unpublished batch: ZERO option/part raster images in tex_zip, md_zip, AND html!
	for _, fmtName := range []string{"tex_zip", "md_zip"} {
		rec := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
			"format": fmtName, "includeAnswers": true, "mistakeIds": []string{"sm_unret_jsonb"},
		}, sCookie)
		if rec.Code != http.StatusOK {
			t.Fatalf("export %s failed: %d %s", fmtName, rec.Code, rec.Body.String())
		}
		entries := readZipMap(t, rec.Body.Bytes())
		if len(entries) != 1 {
			t.Fatalf("unpublished batch %s leaked option/part figure assets: %v", fmtName, mapKeys(entries))
		}
	}
	htmlRec := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"format": "html", "includeAnswers": true, "mistakeIds": []string{"sm_unret_jsonb"},
	}, sCookie)
	if strings.Contains(htmlRec.Body.String(), "data:image/") || strings.Contains(htmlRec.Body.String(), "SECRET_ANA") {
		t.Fatalf("unpublished batch HTML leaked inline image or secret analysis")
	}

	// B. Orphan deleted-batch free-grading mistake (only history_result_ids non-empty): fail-closed!
	orphanRec := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"format": "tex_zip", "includeAnswers": true, "mistakeIds": []string{"sm_orphan_hist"},
	}, sCookie)
	if orphanRec.Code != http.StatusOK {
		t.Fatalf("orphan export failed: %d %s", orphanRec.Code, orphanRec.Body.String())
	}
	orphanEntries := readZipMap(t, orphanRec.Body.Bytes())
	if len(orphanEntries) != 1 {
		t.Fatalf("orphan deleted-batch mistake leaked figure image: %v", mapKeys(orphanEntries))
	}
	orphanTex := string(orphanEntries["worksheet.tex"])
	if strings.Contains(orphanTex, "SECRET_DELETED_BATCH_ANALYSIS") || strings.Contains(orphanTex, `SECRET\_DELETED\_BATCH\_ANALYSIS`) {
		t.Fatalf("orphan deleted-batch mistake fail-open leaked analysisLatex!")
	}

	// C. Cross-attempt merged mistake: falls back to visible old batch B, never leaks withdrawn_new.png!
	fbRec := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"format": "tex_zip", "includeAnswers": true, "mistakeIds": []string{"sm_fallback"},
	}, sCookie)
	if fbRec.Code != http.StatusOK {
		t.Fatalf("fallback export failed: %d %s", fbRec.Code, fbRec.Body.String())
	}
	fbEntries := readZipMap(t, fbRec.Body.Bytes())
	if !strings.Contains(string(fbEntries["worksheet.tex"]), `VISIBLE\_OLD\_ANS`) {
		t.Fatalf("expected fallback to visible batch B answer:\n%s", string(fbEntries["worksheet.tex"]))
	}
	withdrawnBytes := makePNGBytes(t, 40, 40, color.RGBA{255, 0, 0, 255})
	for name, data := range fbEntries {
		if strings.HasPrefix(name, "figures/") && bytes.Equal(data, withdrawnBytes) {
			t.Fatalf("fallback export leaked withdrawn batch A image bytes in %s!", name)
		}
	}

	// D. GET /student/mistakes/export supports mistakeIds & includeStudentWrong=false
	getRec := f.do(http.MethodGet, "/student/mistakes/export?format=md&mistakeIds=sm_fallback&includeStudentWrong=false", nil, sCookie)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET student export failed: %d %s", getRec.Code, getRec.Body.String())
	}
	if strings.Contains(getRec.Body.String(), "新错解") {
		t.Fatalf("GET includeStudentWrong=false leaked student wrong answer")
	}
}

func TestSSOTPriorityEmptyRubricOverrideTeacherMistakeEditsAndBudgets(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 21, 10, 0, 0, 0, time.UTC)

	f.seedUser("t_ss", "teacher_ss", "teacher", "Passw0rd!23")
	cookie := f.loginAs("teacher_ss", "Passw0rd!23")
	qImg := makePNGBytes(t, 50, 50, color.RGBA{10, 200, 10, 255})
	pqImg := makePNGBytes(t, 50, 50, color.RGBA{200, 10, 10, 255})
	f.putAsset("ssot/q_new.png", qImg)
	f.putAsset("ssot/pq_stale.png", pqImg)

	rubricJSON, _ := json.Marshal([]map[string]any{{"id": "r1", "step": "母题采分点", "points": 5, "rule": ""}})
	ansFilesJSON, _ := json.Marshal([]map[string]any{{"key": "ans/secret.pdf", "name": "secret.pdf"}})
	partsNoSlice, _ := json.Marshal([]map[string]any{{"id": "p1", "partNo": "1", "kind": "written", "maxScore": 5, "stemLatex": "小问"}})
	badPartTikZ := `\begin{tikzpicture}\draw (0,0)--(2,0);\node at (1,1) {$中文$};\end{tikzpicture}`
	partsBadTikZ, _ := json.Marshal([]map[string]any{{"id": "p2", "partNo": "1", "kind": "written", "maxScore": 5, "stemLatex": "小问2", "figureTikz": badPartTikZ}})
	residualOpts, _ := json.Marshal([]map[string]any{{"key": "A", "contentLatex": "", "figureImageKey": "ssot/pq_stale.png"}})

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at)
		VALUES ('p_ss', 't_ss', 'SSOT验证卷', '数学', '[]'::jsonb, $1::jsonb, 1, 'done', $2, $2)`, string(ansFilesJSON), now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, structured_options, option_layout, parts, answer_latex, analysis_latex, figure_kind, figure_image_key, figure_mode, rubric, created_at, updated_at) VALUES
		('q_ss1', 't_ss', 'verified', 'written', 10, '母题题干1', '[]'::jsonb, 'auto', $1::jsonb, '母题答案', '母题解析', 'illustration', 'ssot/q_new.png', 'image', $2::jsonb, $3, $3),
		('q_ss2', 't_ss', 'verified', 'choice',  5,  '图内选项题', $4::jsonb, 'in_stem_figure', $5::jsonb, 'A', '', 'illustration', 'ssot/q_new.png', 'image', '[]'::jsonb, $3, $3)`,
		string(partsNoSlice), string(rubricJSON), now, string(residualOpts), string(partsBadTikZ))
	f.mustExec(`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex, figure_image_key, created_at, updated_at)
		VALUES ('pi_ss1', 'p_ss', 't_ss', 'q_ss1', 0, '1', 'written', 10, '旧镜像题干', 'ssot/pq_stale.png', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, rubric_override, created_at, updated_at) VALUES
		('pi_ss1', 'p_ss', 'q_ss1', 't_ss', 0, '1', 10, '[]'::jsonb, $1, $1),
		('pi_ss2', 'p_ss', 'q_ss2', 't_ss', 1, '2', 5,  NULL,        $1, $1)`, now)

	// 1. SSOT figure priority (q.figure_image_key > pq.figure_image_key) & empty rubric_override='[]'
	jsonRec := f.do(http.MethodGet, "/papers/p_ss/export?format=json&showAnswers=false", nil, cookie)
	if jsonRec.Code != http.StatusOK {
		t.Fatalf("paper JSON export failed: %d %s", jsonRec.Code, jsonRec.Body.String())
	}
	var pj exports.PaperExportJSON
	if err := json.Unmarshal(jsonRec.Body.Bytes(), &pj); err != nil {
		t.Fatalf("unmarshal PaperExportJSON: %v", err)
	}
	if string(pj.AnswerFiles) != "[]" {
		t.Fatalf("showAnswers=false leaked answerFiles: %s", string(pj.AnswerFiles))
	}
	if pj.Questions[0].FigureImageKey == nil || *pj.Questions[0].FigureImageKey != "ssot/q_new.png" {
		t.Fatalf("SSOT priority inverted: got %v", pj.Questions[0].FigureImageKey)
	}
	if pj.Questions[0].Parts[0].StructuredOptions == nil || pj.Questions[0].Parts[0].Rubric == nil {
		t.Fatalf("expected non-nil empty slices on QuestionPart in format=json")
	}
	jsonWithAns := f.do(http.MethodGet, "/papers/p_ss/export?format=json&showAnswers=true", nil, cookie)
	var pjAns exports.PaperExportJSON
	_ = json.Unmarshal(jsonWithAns.Body.Bytes(), &pjAns)
	if len(pjAns.Questions[0].Rubric) != 0 {
		t.Fatalf("expected empty rubric_override='[]' to clear rubric, got %+v", pjAns.Questions[0].Rubric)
	}

	// 2. Preflight short-circuits in_stem_figure options & checks part.FigureTikZ quality
	pfRec := f.do(http.MethodGet, "/papers/p_ss/export-preflight", nil, cookie)
	if pfRec.Code != http.StatusOK {
		t.Fatalf("preflight failed: %d %s", pfRec.Code, pfRec.Body.String())
	}
	var pf exports.PaperExportPreflightResult
	_ = json.Unmarshal(pfRec.Body.Bytes(), &pf)
	if pf.RasterFigureCount != 2 {
		t.Fatalf("in_stem_figure residual option inflated rasterFigureCount: got %d want 2", pf.RasterFigureCount)
	}
	foundPartTikZ := false
	for _, iss := range pf.Issues {
		if iss.Target == "part" && iss.WarningCode == "tikz_quality_warning" {
			foundPartTikZ = true
		}
	}
	if !foundPartTikZ {
		t.Fatalf("expected part.FigureTikZ tikz_quality_warning in preflight issues: %+v", pf.Issues)
	}

	// 3. Teacher mistakeIds export keeps teacher's mistake edits over pool question
	f.mustExec(`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, created_at, updated_at)
		VALUES ('m_edit', 't_ss', 'q_ss1', '修订错题', '教师手工修订题干_CUSTOM', '错解', '教师手工修订解析_CUSTOM', 'auto', $1, $1)`, now)
	wsRec := f.do(http.MethodPost, "/exports/worksheet", map[string]any{
		"format": "md", "includeAnswers": true, "mistakeIds": []string{"m_edit"},
	}, cookie)
	if wsRec.Code != http.StatusOK {
		t.Fatalf("worksheet mistakeIds export failed: %d %s", wsRec.Code, wsRec.Body.String())
	}
	if !strings.Contains(wsRec.Body.String(), "教师手工修订题干_CUSTOM") || !strings.Contains(wsRec.Body.String(), "教师手工修订解析_CUSTOM") {
		t.Fatalf("mistakeIds export overwrote teacher edits:\n%s", wsRec.Body.String())
	}

	// 4. Phase A inline HTML base64 budget check returns 409 BEFORE HTTP 200 (200x 800KB > 128MB base64)
	bigPNG := makePNGBytes(t, 20, 20, color.RGBA{1, 2, 3, 255})
	padded := make([]byte, 800_000)
	copy(padded, bigPNG)
	f.putAsset("ssot/big.png", padded)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ('q_big', 't_ss', 'verified', 'written', 5, '大图', 'illustration', 'ssot/big.png', 'image', $1, $1)`, now)
	repIDs := make([]string, 150)
	for i := range repIDs {
		repIDs[i] = "q_big"
	}
	budRec := f.do(http.MethodPost, "/exports/worksheet", map[string]any{
		"format": "html", "questionIds": repIDs,
	}, cookie)
	if budRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict when repeated HTML inline base64 exceeds MaxBundleBytes, got %d", budRec.Code)
	}

	// 5. Strict JSON > 1 MiB body returns 413 Payload Too Large
	hugeBody := append([]byte(`{"format":"md","questionIds":["q_ss1"]}`), bytes.Repeat([]byte(" "), (1<<20)+64)...)
	req := httptest.NewRequest(http.MethodPost, "/api/exports/worksheet", bytes.NewReader(hugeBody))
	req.RemoteAddr = "198.51.100.20:54321"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", testOrigin)
	req.AddCookie(cookie)
	rec413 := httptest.NewRecorder()
	f.router.ServeHTTP(rec413, req)
	if rec413.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for > 1 MiB JSON body with trailing whitespace, got %d %s", rec413.Code, rec413.Body.String())
	}
}
