package exports_test

import (
	"context"
	"encoding/json"
	"image/color"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
)

func (f *exportFixture) mustExec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.pg.Pool.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("exec failed: %v\nsql=%s", err, sql)
	}
}

func TestStudentMistakeExportShowAnswersAndUnreturnedProtection(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 20, 10, 0, 0, 0, time.UTC)

	f.seedUser("t_stu", "teacher_stu", "teacher", "Passw0rd!23")
	f.seedUser("s1", "student_one", "student", "Passw0rd!23")
	f.seedUser("s2", "student_two", "student", "Passw0rd!23")
	tCookie := f.loginAs("teacher_stu", "Passw0rd!23")
	s1Cookie := f.loginAs("student_one", "Passw0rd!23")
	s2Cookie := f.loginAs("student_two", "Passw0rd!23")

	f.putAsset("crops/unreturned_crop.png", makePNGBytes(t, 40, 40, color.RGBA{200, 10, 10, 255}))
	f.putAsset("crops/returned_crop.png", makePNGBytes(t, 40, 40, color.RGBA{10, 140, 200, 255}))

	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c1', 't_stu', '高一(1)班', '123456', $1)`, now)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem1', 'c1', 's1', $1)`, now)

	partsJSON, _ := json.Marshal([]map[string]any{{
		"id": "sp1", "partNo": "1", "kind": "written", "maxScore": 5,
		"stemLatex": "小问题干", "structuredOptions": []any{}, "optionLayout": "auto",
		"answerLatex": "SECRET_PART_ANSWER_999", "analysisLatex": "SECRET_PART_ANALYSIS_999",
		"rubric": []any{}, "figureSvg": nil, "figureImageKey": nil,
	}})
	rubricJSON, _ := json.Marshal([]map[string]any{{
		"id": "r1", "step": "SECRET_RUBRIC_STEP", "points": 5, "rule": "按步给分",
	}})
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_image_key, rubric, created_at, updated_at)
		VALUES
		('q_hide',  't_stu', 'verified', '数学', 'written', 10, '已知函数求极值。', $1::jsonb, 'SECRET_ANSWER_HIDE', 'SECRET_ANALYSIS_HIDE', 'official', 'illustration', 'crops/returned_crop.png', $2::jsonb, $3, $3),
		('q_unret', 't_stu', 'verified', '数学', 'written', 10, '未发还考试压轴题。', '[]'::jsonb, 'SECRET_ANSWER_UNRET', 'SECRET_ANALYSIS_UNRET', 'official', 'illustration', 'crops/unreturned_crop.png', '[]'::jsonb, $3, $3),
		('q_open',  't_stu', 'verified', '数学', 'written', 10, '已开放答案练习题。', '[]'::jsonb, 'VISIBLE_ANSWER_OK', 'VISIBLE_ANALYSIS_OK', 'official', 'none', NULL, '[]'::jsonb, $3, $3)
	`, string(partsJSON), string(rubricJSON), now)

	f.mustExec(`
		INSERT INTO batches (id, owner_id, title, class_id, published, show_answers, created_at) VALUES
		('b_hide',  't_stu', '阶段测验A', 'c1', true, false, $1),
		('b_unret', 't_stu', '未发还测验', 'c1', true, true,  $1),
		('b_open',  't_stu', '开放解析测验', 'c1', true, true,  $1)
	`, now)
	f.mustExec(`
		INSERT INTO assignments (id, owner_id, class_id, batch_id, title, created_at, updated_at) VALUES
		('a_hide',  't_stu', 'c1', 'b_hide',  '作业A', $1, $1),
		('a_unret', 't_stu', 'c1', 'b_unret', '作业B', $1, $1),
		('a_open',  't_stu', 'c1', 'b_open',  '作业C', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		('sub_hide',  'b_hide',  's1', '张三', '[]'::jsonb, 1, 'done', $1, $1),
		('sub_unret', 'b_unret', 's1', '张三', '[]'::jsonb, 1, 'done', $1, $1),
		('sub_open',  'b_open',  's1', '张三', '[]'::jsonb, 1, 'done', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES
		('as_hide',  'a_hide',  's1', 'sub_hide',  'returned', $1, $1,   $1),
		('as_unret', 'a_unret', 's1', 'sub_unret', 'graded',   $1, NULL, $1),
		('as_open',  'a_open',  's1', 'sub_open',  'returned', $1, $1,   $1)
	`, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr_hide',  'sub_hide',  'q_hide',  0, '1', 1, 'wrong', 0, 10, 'ok', '我的错解A', $1),
		('qr_unret', 'sub_unret', 'q_unret', 0, '1', 1, 'wrong', 0, 10, 'ok', '我的错解B', $1),
		('qr_open',  'sub_open',  'q_open',  0, '1', 1, 'wrong', 0, 10, 'ok', '我的错解C', $1)
	`, now)
	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_image_key, created_at, updated_at) VALUES
		('sm_hide',  's1', 'qr_hide',  'q_hide',  '错题A', '已知函数求极值。', '我的错解A', 'SECRET_MISTAKE_ANALYSIS_HIDE', 'crops/returned_crop.png', $1, $1),
		('sm_unret', 's1', 'qr_unret', 'q_unret', '错题B', '未发还考试压轴题。', '我的错解B', 'SECRET_MISTAKE_ANALYSIS_UNRET', 'crops/unreturned_crop.png', $1, $1),
		('sm_open',  's1', 'qr_open',  'q_open',  '错题C', '已开放答案练习题。', '我的错解C', 'VISIBLE_MISTAKE_ANALYSIS', NULL, $1, $1)
	`, now)

	// 1. Returned batch with showAnswers=false: ZERO answers, analysis, part answers, or rubrics!
	recHide := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"title":          "自测错题卷",
		"format":         "tex",
		"includeAnswers": true,
		"mistakeIds":     []string{"sm_hide"},
	}, s1Cookie)
	if recHide.Code != http.StatusOK {
		t.Fatalf("student export sm_hide failed: %d %s", recHide.Code, recHide.Body.String())
	}
	hideBody := recHide.Body.String()
	for _, secret := range []string{
		"SECRET",
		"SECRET_ANSWER_HIDE",
		"SECRET_ANALYSIS_HIDE",
		"SECRET_PART_ANSWER_999",
		"SECRET_PART_ANALYSIS_999",
		"SECRET_RUBRIC_STEP",
		"SECRET_MISTAKE_ANALYSIS_HIDE",
	} {
		if strings.Contains(hideBody, secret) {
			t.Fatalf("showAnswers=false leaked %q in student export!\n%s", secret, hideBody)
		}
	}
	if !strings.Contains(hideBody, "已知函数求极值") {
		t.Fatalf("expected stem in student export")
	}

	// 2. Unreturned assignment (state='graded'): ZERO answers, analysis, AND ZERO unreturned crop images!
	recUnret := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"title":          "未发还错题卷",
		"format":         "tex_zip",
		"includeAnswers": true,
		"mistakeIds":     []string{"sm_unret"},
	}, s1Cookie)
	if recUnret.Code != http.StatusOK {
		t.Fatalf("student export sm_unret failed: %d %s", recUnret.Code, recUnret.Body.String())
	}
	unretEntries := readZipMap(t, recUnret.Body.Bytes())
	unretTex := string(unretEntries["worksheet.tex"])
	if unretTex == "" {
		t.Fatalf("expected worksheet.tex in student tex_zip, got entries=%v", mapKeys(unretEntries))
	}
	for _, secret := range []string{"SECRET", "SECRET_ANSWER_UNRET", "SECRET_ANALYSIS_UNRET", "SECRET_MISTAKE_ANALYSIS_UNRET"} {
		if strings.Contains(unretTex, secret) {
			t.Fatalf("unreturned assignment leaked %q!\n%s", secret, unretTex)
		}
	}
	if len(unretEntries) != 1 {
		t.Fatalf("unreturned assignment leaked figure files in zip: %v", mapKeys(unretEntries))
	}

	// 3. Returned batch with showAnswers=true: answers ARE included!
	recOpen := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"title":          "开放解析卷",
		"format":         "md",
		"includeAnswers": true,
		"mistakeIds":     []string{"sm_open"},
	}, s1Cookie)
	if recOpen.Code != http.StatusOK {
		t.Fatalf("student export sm_open failed: %d %s", recOpen.Code, recOpen.Body.String())
	}
	if !strings.Contains(recOpen.Body.String(), "VISIBLE_ANSWER_OK") {
		t.Fatalf("expected visible answer for returned showAnswers=true batch")
	}

	// 4. Cross-student IDOR & role checks
	if rec := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
		"format": "tex", "mistakeIds": []string{"sm_open"},
	}, s2Cookie); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-student IDOR, got %d", rec.Code)
	}
	if rec := f.do(http.MethodGet, "/student/mistakes/export?format=md", nil, tCookie); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for teacher calling student endpoint, got %d", rec.Code)
	}
	if rec := f.do(http.MethodGet, "/student/mistakes/export?format=md", nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated student export, got %d", rec.Code)
	}
}

func TestBatchMistakesZipHistoricalProtectionAndInlineHTML(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 20, 11, 0, 0, 0, time.UTC)

	f.seedUser("t_b", "teacher_batch", "teacher", "Passw0rd!23")
	cookie := f.loginAs("teacher_batch", "Passw0rd!23")
	f.putAsset("figs/orig.png", makePNGBytes(t, 48, 36, color.RGBA{20, 100, 180, 255}))

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at)
		VALUES ('p_b', 't_b', '期中卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, answer_latex, figure_kind, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q_orig', 't_b', 'verified', 'written', 10, '历史原题题干 ORIG_STEM', '历史原答案 ORIG_ANS', 'illustration', 'figs/orig.png', 'image', $1, $1),
		('q_var',  't_b', 'verified', 'written', 10, '变式新题 VARIANT_LEAK', '变式答案 VARIANT_ANS', 'none', NULL, 'auto', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pq_rebound', 'p_b', 'q_var', 't_b', 0, '1', 10, $1, $1)`, now)
	f.mustExec(`INSERT INTO batches (id, owner_id, title, paper_id, published, show_answers, created_at)
		VALUES ('b_hist', 't_b', '高二一班期中批改', 'p_b', true, true, $1)`, now)
	f.mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at)
		VALUES ('sub_h1', 'b_hist', '李四', '[]'::jsonb, 1, 'done', 4, 10, $1, $1)`, now)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, comment, error_tag, updated_at)
		VALUES ('qr_h1', 'sub_h1', 'pq_rebound', 'q_orig', 0, '1', 1, 'partial', 4, 10, 'ok', '漏写负号', '符号计算失误', 'calculation', $1)`, now)

	rec := f.do(http.MethodGet, "/batches/b_hist/export-mistakes.zip", nil, cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /batches/b_hist/export-mistakes.zip failed: %d %s", rec.Code, rec.Body.String())
	}
	entries := readZipMap(t, rec.Body.Bytes())
	summary := string(entries["00_全班错题汇总说明.txt"])
	if !strings.Contains(summary, "高二一班期中批改") || !strings.Contains(summary, "第 1 题：失分 1/1 人（100%）") {
		t.Fatalf("unexpected batch summary:\n%s", summary)
	}
	htmlBytes, ok := entries["01_李四_错题巩固卷.html"]
	if !ok {
		t.Fatalf("missing student HTML in batch zip; entries=%v", mapKeys(entries))
	}
	htmlStr := string(htmlBytes)
	if !strings.Contains(htmlStr, "ORIG_STEM") || !strings.Contains(htmlStr, "ORIG_ANS") {
		t.Fatalf("expected original historical stem/answer in batch HTML")
	}
	if strings.Contains(htmlStr, "VARIANT_LEAK") || strings.Contains(htmlStr, "VARIANT_ANS") {
		t.Fatalf("batch export leaked rebound variant question instead of historical question!")
	}
	if !strings.Contains(htmlStr, "data:image/png;base64,") {
		t.Fatalf("expected streamed inline base64 PNG in offline HTML")
	}
	if _, ok := entries["01_李四_错题巩固卷.md"]; !ok {
		t.Fatalf("missing student Markdown in batch zip")
	}
}

func TestPaperExportPreflightParityAndZeroFalsePositivesOnM0ATikZ(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2026, 4, 20, 12, 0, 0, 0, time.UTC)

	f.seedUser("t_pf", "teacher_pf", "teacher", "Passw0rd!23")
	cookie := f.loginAs("teacher_pf", "Passw0rd!23")
	f.putAsset("pf/warn_crop.png", makePNGBytes(t, 50, 50, color.RGBA{90, 90, 90, 255}))

	validAdjacentM0ATikZ := m0aSampleTikZ + "\n% extra check\n" +
		`\begin{tikzpicture}\node {$A$}; \node {时间(s)}; \node {$B$}; \node at (1,1) {$A(0, 120)$};\end{tikzpicture}`
	if issue := exports.InspectTikZQualityIssue(validAdjacentM0ATikZ); issue != "" {
		t.Fatal(issue)
	}
	badTikZ := `\begin{tikzpicture}\draw (0,0) -- (3,0);\node at (1,1) {$面积=5$};\end{tikzpicture}`

	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at)
		VALUES ('p_pf', 't_pf', '预检契约测试卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key, created_at)
		VALUES ('dp_pf1', 'paper', 'p_pf', 'p_pf', 1, 1000, 1400, 'pf/p1.jpg', 'pf/p1_prev.jpg', $1)`, now)
	f.mustExec(`INSERT INTO questions (id, owner_id, pool_status, kind, default_max_score, stem_latex, figure_kind, figure_tikz, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('q_ok_tikz',  't_pf', 'verified', 'written', 10, '如图所示求面积。', 'geometry', $2, NULL, 'auto', $1, $1),
		('q_bad_tikz', 't_pf', 'verified', 'written', 10, '如图所示求周长。', 'geometry', $3, NULL, 'auto', $1, $1),
		('q_missing',  't_pf', 'verified', 'written', 10, '如图所示，缺少配图。', 'geometry', NULL, NULL, 'auto', $1, $1),
		('q_spatial',  't_pf', 'verified', 'written', 10, '如图所示，带空间告警。', 'illustration', NULL, 'pf/warn_crop.png', 'image', $1, $1)`, now, validAdjacentM0ATikZ, badTikZ)
	// Adjacent blocks pass the quality lint but require a standalone SVG fallback.
	f.mustExec(`UPDATE questions SET figure_svg=$1 WHERE id='q_ok_tikz'`, cleanOptionSVG)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pq_ok_tikz',  'p_pf', 'q_ok_tikz',  't_pf', 0, '1', 10, $1, $1),
		('pq_bad_tikz', 'p_pf', 'q_bad_tikz', 't_pf', 1, '2', 10, $1, $1),
		('pq_missing',  'p_pf', 'q_missing',  't_pf', 2, '3', 10, $1, $1),
		('pq_spatial',  'p_pf', 'q_spatial',  't_pf', 3, '4', 10, $1, $1)`, now)
	f.mustExec(`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_image_key, verification_status, verification_note, created_at, updated_at)
		VALUES ('sr_pf1', 'dp_pf1', 'question_stem_figure', 'pq_spatial', '', '[100,100,400,400]'::jsonb, 'pf/warn_crop.png', 'page_mismatch_warning', '疑似第2页', $1, $1)`, now)

	rec := f.do(http.MethodGet, "/papers/p_pf/export-preflight", nil, cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /papers/p_pf/export-preflight failed: %d %s", rec.Code, rec.Body.String())
	}
	var res exports.PaperExportPreflightResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode preflight response: %v", err)
	}
	if res.PaperID != "p_pf" || res.QuestionCount != 4 || !res.HasRasterFigures || res.RasterFigureCount != 1 || res.VectorFigureCount != 2 {
		t.Fatalf("unexpected preflight summary: %+v", res)
	}
	if res.RecommendedTexFormat != "tex_zip" || res.RecommendedMdFormat != "md_zip" {
		t.Fatalf("unexpected recommended formats: tex=%s md=%s", res.RecommendedTexFormat, res.RecommendedMdFormat)
	}
	if res.MissingCount != 3 || len(res.Issues) != 3 {
		t.Fatalf("expected exactly 3 issues (bad tikz + missing fig + spatial warn, ZERO on valid M0-A tikz), got %+v", res.Issues)
	}
	for _, iss := range res.Issues {
		if iss.PaperQuestionID == "pq_ok_tikz" {
			t.Fatalf("FALSE POSITIVE on valid M0-A TikZ: %+v", iss)
		}
	}
}
