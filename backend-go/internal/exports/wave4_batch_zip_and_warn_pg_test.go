package exports_test

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_BatchMistakesZip_Anomalies_UnsettledHeader_And_WarnedUnverifiedStripPG(t *testing.T) {
	f := newExportFixture(t)
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)

	f.seedUser("t_w4", "teacher_w4_zip", "teacher", "Passw0rd!23")
	f.seedUser("s_w4", "student_w4_exp", "student", "Passw0rd!23")
	tCookie := f.loginAs("teacher_w4_zip", "Passw0rd!23")
	sCookie := f.loginAs("student_w4_exp", "Passw0rd!23")

	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('c_w4', 't_w4', '巩固卷门禁班', '314159', $1)`, now)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('m_w4', 'c_w4', 's_w4', $1)`, now)

	// 1. Batch where ALL done submissions carry unresolved grading_anomalies -> 409 Conflict!
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, rubric, parts, created_at, updated_at)
		VALUES
		('q_w4_clean', 't_w4', 'verified',  '数学', 'written', 10, '已审校正常题干_CLEAN', 'CLEAN_VERIFIED_ANS_01', 'CLEAN_VERIFIED_ANA_01', 'official',
		 '[{"id":"rc","step":"CLEAN_VERIFIED_RUBRIC_01","points":10,"rule":""}]'::jsonb, '[]'::jsonb, $1, $1),
		('q_w4_cand',  't_w4', 'candidate', '数学', 'written', 10, '未审候选AI题干_CAND', 'UNVER_CAND_ANS_SECRET', 'UNVER_CAND_ANA_SECRET', 'ai_generated',
		 '[{"id":"ru","step":"UNVER_CAND_RUBRIC_SECRET","points":10,"rule":""}]'::jsonb, '[]'::jsonb, $1, $1),
		('q_w4_topw',  't_w4', 'verified',  '数学', 'written', 10, '顶层冲突告警题干_TOPW', 'WARN_TOP_ANS_SECRET', '推导过程\n[多窗口答案冲突待核]', 'teacher',
		 '[{"id":"rt","step":"WARN_TOP_RUBRIC_SECRET","points":10,"rule":""}]'::jsonb, '[]'::jsonb, $1, $1),
		('q_w4_partw', 't_w4', 'verified',  '数学', 'written', 10, '子问未验算题干_PARTW', 'WARN_PART_TOPANS_SECRET', 'CLEAN_TOP_ANA_OF_PARTW', 'official',
		 '[{"id":"rp0","step":"WARN_PART_TOPRUB_SECRET","points":10,"rule":""}]'::jsonb,
		 '[{"id":"p1","partNo":"(1)","kind":"written","maxScore":10,"stemLatex":"求几何角","answerLatex":"WARN_PART_ANS_SECRET","analysisLatex":"角度推导[几何定锚未经数值沙箱验证]","rubric":[{"id":"rp1","step":"WARN_PART_RUBRIC_SECRET","points":10,"rule":""}]}]'::jsonb,
		 $1, $1)
	`, now)

	f.mustExec(`INSERT INTO batches (id, owner_id, title, published, show_answers, created_at) VALUES ('b_w4_only_anom', 't_w4', '全员异常批次', false, true, $1)`, now)
	f.mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, grading_anomalies, created_at, updated_at)
		VALUES ('sub_only_anom', 'b_w4_only_anom', '异常甲', '[]'::jsonb, 1, 'done', 0, 10, 1, '[{"kind":"unknown_question_no","questionNo":"99"}]'::jsonb, $1, $1)`, now)
	f.mustExec(`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ('qr_only_anom', 'sub_only_anom', 'q_w4_clean', 0, '1', 1, 'wrong', 0, 10, 'ok', '错解', $1)`, now)

	recAllAnom := f.do(http.MethodGet, "/batches/b_w4_only_anom/export-mistakes.zip", nil, tCookie)
	if recAllAnom.Code != http.StatusConflict {
		t.Fatalf("expected 409 when all done submissions have grading_anomalies, got %d %s", recAllAnom.Code, recAllAnom.Body.String())
	}

	// 2. Mixed batch with:
	//    - sub_anom_skip: has grading_anomalies -> MUST be skipped from ZIP bundles!
	//    - sub_unsettled: has needs_review_count=1 + an unsettled question + 5 wrong items (clean, cand, top-warn, part-warn, free draft_standard)
	//      -> header scoreSummary MUST be "待核定" (NEVER "12 / 60 分") and all unverified/warned answers/rubrics/analysis MUST be stripped!
	draftStd := `{"status":"ready","questions":[{"no":"5","stemLatex":"自由直批题干_DQ5","answerLatex":"DQ_UNVER_ANS_SECRET","analysisLatex":"DQ_UNVER_ANA_SECRET","rubric":[{"id":"rdq","step":"DQ_UNVER_RUBRIC_SECRET","points":10,"rule":""}]}]}`
	f.mustExec(`INSERT INTO batches (id, owner_id, class_id, title, published, show_answers, draft_standard, created_at)
		VALUES ('b_w4_mix', 't_w4', 'c_w4', '全班巩固卷脱敏批次', true, true, $1::jsonb, $2)`, draftStd, now)
	f.mustExec(`
		INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, grading_anomalies, created_at, updated_at) VALUES
		('sub_anom_skip', 'b_w4_mix', NULL,   '越界生', '[]'::jsonb, 1, 'done', 2,  10, 1, '[{"kind":"duplicate_question_no","questionNo":"1"}]'::jsonb, $1, $1),
		('sub_unsettled', 'b_w4_mix', 's_w4', '待核生', '[]'::jsonb, 1, 'done', 12, 60, 1, '[]'::jsonb, $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr_m_anom',  'sub_anom_skip', 'q_w4_clean', 0, '1', 1, 'wrong',   0, 10, 'ok',           'ANOM_STUDENT_WRONG_LEAK', $1),
		('qr_m_clean', 'sub_unsettled', 'q_w4_clean', 0, '1', 1, 'wrong',   2, 10, 'ok',           '学生正常题错解', $1),
		('qr_m_cand',  'sub_unsettled', 'q_w4_cand',  1, '2', 1, 'wrong',   0, 10, 'ok',           '学生候选题错解', $1),
		('qr_m_topw',  'sub_unsettled', 'q_w4_topw',  2, '3', 1, 'wrong',   0, 10, 'ok',           '学生冲突题错解', $1),
		('qr_m_partw', 'sub_unsettled', 'q_w4_partw', 3, '4', 1, 'wrong',   0, 10, 'ok',           '学生几何题错解', $1),
		('qr_m_dq',    'sub_unsettled', NULL,         4, '5', 1, 'wrong',   0, 10, 'ok',           '学生自由题错解', $1),
		('qr_m_pend',  'sub_unsettled', 'q_w4_clean', 5, '6', 1, 'review', 10, 10, 'needs_review', 'UNSETTLED_DRAFT_SCORE_10', $1)
	`, now)

	recZip := f.do(http.MethodGet, "/batches/b_w4_mix/export-mistakes.zip", nil, tCookie)
	if recZip.Code != http.StatusOK {
		t.Fatalf("GET /batches/b_w4_mix/export-mistakes.zip failed: %d %s", recZip.Code, recZip.Body.String())
	}
	entries := readZipMap(t, recZip.Body.Bytes())
	for name := range entries {
		if strings.Contains(name, "越界生") {
			t.Fatalf("anomalous submission must be skipped from batch ZIP, found %s", name)
		}
	}
	for _, entryName := range []string{"01_待核生_错题巩固卷.html", "01_待核生_错题巩固卷.md"} {
		raw, ok := entries[entryName]
		if !ok {
			t.Fatalf("missing %s in ZIP entries %v", entryName, mapKeys(entries))
		}
		text := strings.ReplaceAll(string(raw), `\_`, `_`)
		if !strings.Contains(text, "待核定") || strings.Contains(text, "12 / 60") {
			t.Fatalf("%s failed unsettled score header guard:\n%s", entryName, text)
		}
		if !strings.Contains(text, "CLEAN_VERIFIED_ANS_01") {
			t.Fatalf("%s stripped verified clean answer:\n%s", entryName, text)
		}
		for _, forbidden := range []string{
			"ANOM_STUDENT_WRONG_LEAK", "UNSETTLED_DRAFT_SCORE_10",
			"UNVER_CAND_ANS_SECRET", "UNVER_CAND_ANA_SECRET", "UNVER_CAND_RUBRIC_SECRET",
			"WARN_TOP_ANS_SECRET", "冲突待核", "WARN_TOP_RUBRIC_SECRET",
			"WARN_PART_TOPANS_SECRET", "CLEAN_TOP_ANA_OF_PARTW", "WARN_PART_TOPRUB_SECRET",
			"WARN_PART_ANS_SECRET", "未经数值沙箱验证", "WARN_PART_RUBRIC_SECRET",
			"DQ_UNVER_ANS_SECRET", "DQ_UNVER_ANA_SECRET", "DQ_UNVER_RUBRIC_SECRET",
		} {
			if strings.Contains(text, forbidden) {
				t.Fatalf("%s leaked unverified/warned content %q:\n%s", entryName, forbidden, text)
			}
		}
	}

	// 3. Student export (0024-P0-1c) also strips teacher/official questions carrying "冲突待核" or "未经数值沙箱验证"!
	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at) VALUES
		('sm_w4_top',  's_w4', 'qr_m_topw',  'q_w4_topw',  '冲突错题', '顶层冲突告警题干_TOPW', '学生冲突题错解', 'STALE_CACHED_冲突待核', $1, $1),
		('sm_w4_part', 's_w4', 'qr_m_partw', 'q_w4_partw', '几何错题', '子问未验算题干_PARTW',  '学生几何题错解', 'STALE_CACHED_PART_ANA', $1, $1)
	`, now)
	for _, fmtName := range []string{"md", "html", "tex"} {
		recStu := f.do(http.MethodPost, "/student/mistakes/export", map[string]any{
			"format": fmtName, "includeAnswers": true, "includeAnalysis": true,
			"mistakeIds": []string{"sm_w4_top", "sm_w4_part"},
		}, sCookie)
		if recStu.Code != http.StatusOK {
			t.Fatalf("student export %s failed: %d %s", fmtName, recStu.Code, recStu.Body.String())
		}
		norm := strings.ReplaceAll(recStu.Body.String(), `\_`, `_`)
		for _, secret := range []string{
			"WARN_TOP_ANS_SECRET", "冲突待核", "WARN_TOP_RUBRIC_SECRET",
			"WARN_PART_TOPANS_SECRET", "CLEAN_TOP_ANA_OF_PARTW", "WARN_PART_TOPRUB_SECRET",
			"WARN_PART_ANS_SECRET", "未经数值沙箱验证", "WARN_PART_RUBRIC_SECRET", "STALE_CACHED_PART_ANA",
		} {
			if strings.Contains(norm, secret) {
				t.Fatalf("student export %s leaked warned question content %q:\n%s", fmtName, secret, norm)
			}
		}
	}

	// 4. Teacher worksheet export (POST /exports/worksheet across questionIds, questionResultIds, mistakeIds)
	// and paper export (GET /papers/{id}/export?format=html|json&showAnswers=true) strip unverified AI answers & conflict tags (1224-P1-1)!
	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at) VALUES
		('tm_w4_clean', 't_w4', 'q_w4_clean', '干净错题', '已审干净题干', '错1', '干净解析', $1, $1),
		('tm_w4_cand',  't_w4', 'q_w4_cand',  '未审错题', '未审候选AI题干', '错2', 'UNVER_CAND_ANA_SECRET', $1, $1),
		('tm_w4_topw',  't_w4', 'q_w4_topw',  '冲突错题', '顶层冲突告警题干_TOPW', '错3', '冲突待核', $1, $1)
	`, now)
	for _, wsPayload := range []map[string]any{
		{"format": "html", "includeAnswers": true, "includeAnalysis": true, "questionIds": []string{"q_w4_clean", "q_w4_cand", "q_w4_topw", "q_w4_partw"}},
		{"format": "html", "includeAnswers": true, "includeAnalysis": true, "questionResultIds": []string{"qr_m_clean", "qr_m_cand", "qr_m_topw", "qr_m_partw", "qr_m_dq"}},
		{"format": "html", "includeAnswers": true, "includeAnalysis": true, "mistakeIds": []string{"tm_w4_clean", "tm_w4_cand", "tm_w4_topw"}},
	} {
		recWS := f.do(http.MethodPost, "/exports/worksheet", wsPayload, tCookie)
		if recWS.Code != http.StatusOK {
			t.Fatalf("POST /exports/worksheet failed (%v): %d %s", wsPayload, recWS.Code, recWS.Body.String())
		}
		wsText := recWS.Body.String()
		if !strings.Contains(wsText, "CLEAN_VERIFIED_ANS_01") {
			t.Fatalf("worksheet export stripped verified clean answer (%v):\n%s", wsPayload, wsText)
		}
		for _, forbidden := range []string{
			"UNVER_CAND_ANS_SECRET", "UNVER_CAND_ANA_SECRET", "UNVER_CAND_RUBRIC_SECRET",
			"WARN_TOP_ANS_SECRET", "冲突待核", "WARN_TOP_RUBRIC_SECRET",
			"WARN_PART_TOPANS_SECRET", "WARN_PART_ANS_SECRET", "未经数值沙箱验证",
			"DQ_UNVER_ANS_SECRET", "DQ_UNVER_ANA_SECRET", "DQ_UNVER_RUBRIC_SECRET",
		} {
			if strings.Contains(wsText, forbidden) {
				t.Fatalf("worksheet export (%v) leaked %q:\n%s", wsPayload, forbidden, wsText)
			}
		}
	}

	f.mustExec(`
		INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		VALUES ('p_w4_exp', 't_w4', '混合导出校验卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'visual', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi_w4_1', 'p_w4_exp', 'q_w4_clean', 't_w4', 0, '1', 5, $1, $1),
		('pi_w4_2', 'p_w4_exp', 'q_w4_cand',  't_w4', 1, '2', 5, $1, $1),
		('pi_w4_3', 'p_w4_exp', 'q_w4_topw',  't_w4', 2, '3', 5, $1, $1),
		('pi_w4_4', 'p_w4_exp', 'q_w4_partw', 't_w4', 3, '4', 10, $1, $1)
	`, now)
	for _, fmtName := range []string{"html", "json"} {
		recP := f.do(http.MethodGet, "/papers/p_w4_exp/export?format="+fmtName+"&showAnswers=true", nil, tCookie)
		if recP.Code != http.StatusOK {
			t.Fatalf("GET /papers/p_w4_exp/export?format=%s failed: %d %s", fmtName, recP.Code, recP.Body.String())
		}
		pText := recP.Body.String()
		if !strings.Contains(pText, "CLEAN_VERIFIED_ANS_01") {
			t.Fatalf("paper export %s stripped verified clean answer:\n%s", fmtName, pText)
		}
		for _, forbidden := range []string{
			"UNVER_CAND_ANS_SECRET", "UNVER_CAND_ANA_SECRET", "UNVER_CAND_RUBRIC_SECRET",
			"WARN_TOP_ANS_SECRET", "冲突待核", "WARN_TOP_RUBRIC_SECRET",
			"WARN_PART_TOPANS_SECRET", "WARN_PART_ANS_SECRET", "未经数值沙箱验证", "WARN_PART_RUBRIC_SECRET",
		} {
			if strings.Contains(pText, forbidden) {
				t.Fatalf("paper export %s leaked %q:\n%s", fmtName, forbidden, pText)
			}
		}
	}
}
