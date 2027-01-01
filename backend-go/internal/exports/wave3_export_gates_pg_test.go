package exports_test

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_WorksheetResultGates_CorrectVerdictExclusion_And_IndependentStudentWrongPG(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)

	f.seedUser("t_w3", "teacher_w3_exp", "teacher", "Passw0rd!23")
	tCookie := f.loginAs("teacher_w3_exp", "Passw0rd!23")

	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, rubric, created_at, updated_at)
		VALUES
		('q_w3_1', 't_w3', 'verified', '数学', 'written', 10, '求函数极值题干1', 'STD_ANS_SECRET_01', 'STD_ANA_SECRET_01', 'official', '[{"id":"r1","step":"STD_RUBRIC_SECRET_01","points":10,"rule":""}]'::jsonb, $1, $1),
		('q_w3_2', 't_w3', 'verified', '数学', 'written', 10, '求数列通项题干2', 'STD_ANS_SECRET_02', 'STD_ANA_SECRET_02', 'official', '[]'::jsonb, $1, $1)
	`, now)
	f.mustExec(`INSERT INTO batches (id, owner_id, title, published, show_answers, created_at) VALUES ('b_w3', 't_w3', '二练终态门禁批次', true, true, $1)`, now)

	f.mustExec(`
		INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_anomalies, created_at, updated_at) VALUES
		('sub_grading', 'b_w3', '未完生', '[]'::jsonb, 1, 'grading', '[]'::jsonb, $1, $1),
		('sub_anomaly', 'b_w3', '异常生', '[]'::jsonb, 1, 'done', '[{"kind":"duplicate_question_no","questionNo":"1"}]'::jsonb, $1, $1),
		('sub_settled', 'b_w3', '正常生', '[]'::jsonb, 1, 'done', '[]'::jsonb, $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, review_hold, recheck, updated_at) VALUES
		('qr_sub_not_done', 'sub_grading', 'q_w3_1', 0, '1', 1, 'wrong',   0,  10, 'ok',           '未完错解', NULL, NULL, $1),
		('qr_sub_anomaly',  'sub_anomaly', 'q_w3_1', 0, '1', 1, 'wrong',   0,  10, 'ok',           '异常错解', NULL, NULL, $1),
		('qr_needs_rev',    'sub_settled', 'q_w3_1', 0, '1', 1, 'wrong',   0,  10, 'needs_review', '待核错解', NULL, NULL, $1),
		('qr_rev_hold',     'sub_settled', 'q_w3_1', 1, '2', 1, 'wrong',   0,  10, 'ok',           '暂挂错解', 'retake_requested', NULL, $1),
		('qr_pend_recheck', 'sub_settled', 'q_w3_1', 2, '3', 1, 'wrong',   0,  10, 'ok',           '复核中错解', NULL, '{"status":"pending"}'::jsonb, $1),
		('qr_settled_ok',   'sub_settled', 'q_w3_1', 3, '4', 1, 'wrong',   2,  10, 'ok',           'ACTUAL_WRONG_ANS_88', NULL, NULL, $1),
		('qr_settled_full', 'sub_settled', 'q_w3_2', 4, '5', 1, 'correct', 10, 10, 'ok',           'FULL_SCORE_CORRECT_ANS_77', NULL, NULL, $1)
	`, now)

	const wantGateMsg = "所选题目包含待复核、异常或未完成记录，请先核清后再导出"
	for _, badID := range []string{"qr_sub_not_done", "qr_sub_anomaly", "qr_needs_rev", "qr_rev_hold", "qr_pend_recheck"} {
		rec := f.do(http.MethodPost, "/exports/worksheet", map[string]any{
			"format":            "md",
			"questionResultIds": []string{"qr_settled_ok", badID},
		}, tCookie)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), wantGateMsg) {
			t.Fatalf("expected 409 %q for %s, got %d %s", wantGateMsg, badID, rec.Code, rec.Body.String())
		}
	}

	// Settled wrong + settled correct with includeAnswers=false, includeStudentWrong=true across ZIP and direct formats:
	// - Wrong answer ACTUAL_WRONG_ANS_88 MUST be preserved even when includeAnswers=false!
	// - Correct student's FULL_SCORE_CORRECT_ANS_77 MUST NEVER be printed as student wrong answer!
	// - Standard answers/analysis/rubrics MUST NOT appear when includeAnswers=false!
	for _, fmtName := range []string{"tex_zip", "md_zip", "md", "html"} {
		rec := f.do(http.MethodPost, "/exports/worksheet", map[string]any{
			"format":              fmtName,
			"includeAnswers":      false,
			"includeStudentWrong": true,
			"questionResultIds":   []string{"qr_settled_ok", "qr_settled_full"},
		}, tCookie)
		if rec.Code != http.StatusOK {
			t.Fatalf("format=%s failed: %d %s", fmtName, rec.Code, rec.Body.String())
		}
		var content string
		switch fmtName {
		case "tex_zip":
			entries := readZipMap(t, rec.Body.Bytes())
			content = string(entries["worksheet.tex"])
		case "md_zip":
			entries := readZipMap(t, rec.Body.Bytes())
			content = string(entries["worksheet.md"])
		default:
			content = rec.Body.String()
		}
		normContent := strings.ReplaceAll(content, `\_`, `_`)
		if !strings.Contains(normContent, "ACTUAL_WRONG_ANS_88") {
			t.Fatalf("format=%s with includeAnswers=false, includeStudentWrong=true lost student wrong answer:\n%s", fmtName, content)
		}
		for _, forbidden := range []string{
			"FULL_SCORE_CORRECT_ANS_77",
			"STD_ANS_SECRET_01", "STD_ANA_SECRET_01", "STD_RUBRIC_SECRET_01",
			"STD_ANS_SECRET_02", "STD_ANA_SECRET_02",
		} {
			if strings.Contains(normContent, forbidden) {
				t.Fatalf("format=%s leaked %q:\n%s", fmtName, forbidden, content)
			}
		}
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_StudentExportUnverifiedAI_PoolAndDraftStandardZeroLeakPG(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2027, 1, 1, 13, 0, 0, 0, time.UTC)

	f.seedUser("t_u", "teacher_unver", "teacher", "Passw0rd!23")
	f.seedUser("s_u", "student_unver", "student", "Passw0rd!23")
	sCookie := f.loginAs("student_unver", "Passw0rd!23")

	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c_u', 't_u', '未核隔离班', '246810', $1)`, now)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('m_u', 'c_u', 's_u', $1)`, now)

	// 1. Non-snapshot candidate pool question with top-level & part answers/analysis/rubrics
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, rubric, created_at, updated_at)
		VALUES (
			'q_cand_pool', 't_u', 'candidate', '数学', 'written', 12, '候选未核复合题题干',
			'[{"id":"p1","partNo":"(1)","kind":"written","maxScore":6,"stemLatex":"第一小问","answerLatex":"CAND_PART_ANS_11","analysisLatex":"CAND_PART_ANA_12","rubric":[{"id":"pr1","step":"CAND_PART_RUBRIC_13","points":6,"rule":""}]}]'::jsonb,
			'CAND_TOP_ANS_10', 'CAND_TOP_ANA_14', 'ai_generated',
			'[{"id":"tr1","step":"CAND_TOP_RUBRIC_15","points":12,"rule":""}]'::jsonb,
			$1, $1
		)
	`, now)

	// 2. Free-grading draft_standard batch without any verified formal question
	draftStd := `{"status":"ready","questions":[{"no":"1","stemLatex":"自由直批题干_VISIBLE","answerLatex":"DQ_DRAFT_ANS_20","analysisLatex":"DQ_DRAFT_ANA_21","rubric":[{"id":"dr1","step":"DQ_DRAFT_RUBRIC_22","points":10,"rule":""}]}]}`
	f.mustExec(`
		INSERT INTO batches (id, owner_id, title, class_id, published, show_answers, draft_standard, created_at) VALUES
		('b_cand_pool', 't_u', '候选池批次', 'c_u', true, true, NULL, $1),
		('b_free_dq',   't_u', '自由直批批次', 'c_u', true, true, $2::jsonb, $1)
	`, now, draftStd)
	f.mustExec(`
		INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		('sub_cp', 'b_cand_pool', 's_u', '学生', '[]'::jsonb, 1, 'done', $1, $1),
		('sub_dq', 'b_free_dq',   's_u', '学生', '[]'::jsonb, 1, 'done', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr_cp', 'sub_cp', 'q_cand_pool', 0, '1', 1, 'wrong', 0, 12, 'ok', '学生错解CP', $1),
		('qr_dq', 'sub_dq', NULL,          0, '1', 1, 'wrong', 0, 10, 'ok', '学生错解DQ', $1)
	`, now)
	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at) VALUES
		('sm_cp', 's_u', 'qr_cp', 'q_cand_pool', '错题CP', '候选未核复合题题干', '学生错解CP', 'CACHED_UNVER_ANA_16', $1, $1),
		('sm_dq', 's_u', 'qr_dq', NULL,          '错题DQ', '',                   '学生错解DQ', 'CACHED_DQ_ANA_23',    $1, $1)
	`, now)

	for _, fmtName := range []string{"md", "tex", "html"} {
		rec := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
			"format":              fmtName,
			"includeAnswers":      true,
			"includeAnalysis":     true,
			"includeStudentWrong": true,
			"mistakeIds":          []string{"sm_cp", "sm_dq"},
		}, sCookie)
		if rec.Code != http.StatusOK {
			t.Fatalf("student export %s failed: %d %s", fmtName, rec.Code, rec.Body.String())
		}
		normBody := strings.ReplaceAll(rec.Body.String(), `\_`, `_`)
		if !strings.Contains(normBody, "候选未核复合题题干") || !strings.Contains(normBody, "自由直批题干_VISIBLE") {
			t.Fatalf("expected visible stems in %s export:\n%s", fmtName, rec.Body.String())
		}
		for _, secret := range []string{
			"CAND_TOP_ANS_10", "CAND_PART_ANS_11", "CAND_PART_ANA_12", "CAND_PART_RUBRIC_13",
			"CAND_TOP_ANA_14", "CAND_TOP_RUBRIC_15", "CACHED_UNVER_ANA_16",
			"DQ_DRAFT_ANS_20", "DQ_DRAFT_ANA_21", "DQ_DRAFT_RUBRIC_22", "CACHED_DQ_ANA_23",
		} {
			if strings.Contains(normBody, secret) {
				t.Fatalf("student export (%s) leaked unverified AI content %q:\n%s", fmtName, secret, rec.Body.String())
			}
		}
	}
}
