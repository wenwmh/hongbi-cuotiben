package classroom_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_MultiModuleSnapshotSlotBinding_And_IncludeUndatedHistoryPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	now := time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-mm", "teacher_mm", "teacher", "TeacherMM!2027", false)
	f.seedUser("s-mm", "student_mm", "student", "StudentMM!2027", false)
	cT := f.loginAs("teacher_mm", "TeacherMM!2027")
	cS := f.loginAs("student_mm", "StudentMM!2027")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "多模块快照班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS, nil)

	// Multi-module paper with TWO questions numbered "1." (Module I Choice #1 and Module II Geometry #1), both with vector SVGs!
	svgMod1 := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="10" y="20">MOD1_VEC_SVG</text></svg>`
	svgMod2 := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="10" y="20">MOD2_VEC_SVG</text></svg>`
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, figure_kind, figure_svg, answer_latex, answer_source, created_at, updated_at)
		VALUES
		('q-mm-1', 't-mm', 'verified', '数学', 'choice',  5,  '如图模块一选择题第1题_FROZEN1', '["A. 1","B. 2","C. 3","D. 4"]'::jsonb, 'geometry', $1, 'B', 'official', $3, $3),
		('q-mm-2', 't-mm', 'verified', '数学', 'written', 10, '如图模块二解答题第1题_FROZEN2', '[]'::jsonb, 'geometry', $2, '15', 'official', $3, $3)
	`, svgMod1, svgMod2, now)
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-mm', 't-mm', '多模块重号卷', '数学', '[]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi-mm-1', 'p-mm', 'q-mm-1', 't-mm', 0, '1.', 5,  $1, $1),
		('pi-mm-2', 'p-mm', 'q-mm-2', 't-mm', 5, '1.', 10, $1, $1)
	`, now)

	// Freeze paper questions into online assignment with showAnswers=false!
	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "paperId": "p-mm", "title": "多模块双1号在线作业",
		"includePaperQuestions": true, "showAnswers": false,
	}, cT, nil))
	if !asgn.HasQuestionSnapshot || asgn.QuestionSnapshotCount != 2 {
		t.Fatalf("expected 2 frozen snapshot items, got %+v", asgn)
	}

	// Verify frozen JSON carries paperItemId and orderIndex.
	var snapRaw string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT question_snapshot::text FROM assignments WHERE id = $1`, asgn.ID).Scan(&snapRaw); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(snapRaw, "pi-mm-1") || !strings.Contains(snapRaw, "pi-mm-2") || !strings.Contains(snapRaw, "paperItemId") {
		t.Fatalf("expected paperItemId in frozen assignment snapshot, got %s", snapRaw)
	}

	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at)
		VALUES ('sub-mm', $1, 's-mm', 'student_mm', '[]'::jsonb, 1, 'done', 0, 15, $2, $2)`, asgn.BatchID, now)
	f.mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at)
		VALUES ('asub-mm', $1, 's-mm', 'sub-mm', 'graded', $2, $2)`, asgn.ID, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr-mm-1', 'sub-mm', 'pi-mm-1', 'pi-mm-1', 'q-mm-1', 0, '1.', 1, '[1]'::jsonb, 'wrong', 0, 5,  'ok', 'C',  $1),
		('qr-mm-2', 'sub-mm', 'pi-mm-2', 'pi-mm-2', 'q-mm-2', 5, '1.', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '12', $1)
	`, now)

	retRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", nil, cT, nil)
	if retRec.Code != http.StatusOK {
		t.Fatalf("return multi-module assignment: %d %s", retRec.Code, retRec.Body.String())
	}

	// Mutate live question stems AFTER assignment creation to prove snapshot slot binding is used!
	f.mustExec(`UPDATE questions SET stem_latex = 'LIVE_MUTATED_STEM_1' WHERE id = 'q-mm-1'`)
	f.mustExec(`UPDATE questions SET stem_latex = 'LIVE_MUTATED_STEM_2' WHERE id = 'q-mm-2'`)

	views := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil))
	if len(views) != 2 {
		t.Fatalf("expected 2 student mistakes, got %d", len(views))
	}
	byQID := map[string]classroom.StudentMistakeView{}
	for _, v := range views {
		if v.BodyFallback || v.StemSource != "assignment_snapshot" {
			t.Fatalf("multi-module duplicate '1.' falsely triggered fallback: %+v", v)
		}
		byQID[*v.QuestionID] = v
	}
	if !strings.Contains(byQID["q-mm-1"].StemLatex, "FROZEN1") || byQID["q-mm-1"].FigureSvg == nil || !strings.Contains(*byQID["q-mm-1"].FigureSvg, "MOD1_VEC_SVG") {
		t.Fatalf("module 1 slot mismatch or vector SVG stripped under showAnswers=false: %+v", byQID["q-mm-1"])
	}
	if !strings.Contains(byQID["q-mm-2"].StemLatex, "FROZEN2") || byQID["q-mm-2"].FigureSvg == nil || !strings.Contains(*byQID["q-mm-2"].FigureSvg, "MOD2_VEC_SVG") {
		t.Fatalf("module 2 slot mismatch or vector SVG stripped under showAnswers=false: %+v", byQID["q-mm-2"])
	}

	expRec := f.doJSON(http.MethodGet, "/api/student/mistakes/export?format=md&includeAnswers=true&includeStudentWrong=true", nil, cS, nil)
	if expRec.Code != http.StatusOK {
		t.Fatalf("export multi-module mistakes: %d %s", expRec.Code, expRec.Body.String())
	}
	expBody := expRec.Body.String()
	if strings.Contains(expBody, "历史题面不可还原") || strings.Contains(expBody, "LIVE_MUTATED_STEM") {
		t.Fatalf("export fell back to live stem or printed fallback warning:\n%s", expBody)
	}
	if !strings.Contains(expBody, "FROZEN1") || !strings.Contains(expBody, "FROZEN2") ||
		!strings.Contains(expBody, "MOD1_VEC_SVG") || !strings.Contains(expBody, "MOD2_VEC_SVG") {
		t.Fatalf("export missing frozen stems or vector SVGs under showAnswers=false:\n%s", expBody)
	}

	// Rule 2 fallback: strip paperItemId from snapshot JSON -> still matches uniquely via orderIndex + normalized no!
	f.mustExec(`UPDATE assignments SET question_snapshot = (
		SELECT jsonb_agg(e - 'paperItemId') FROM jsonb_array_elements(question_snapshot) AS e
	) WHERE id = $1`, asgn.ID)
	viewsRule2 := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil))
	for _, v := range viewsRule2 {
		if v.BodyFallback || v.StemSource != "assignment_snapshot" {
			t.Fatalf("orderIndex+no snapshot fallback failed: %+v", v)
		}
	}

	// --- Item 6 (2031-P2-1c): includeUndated optional query/body parameter ---
	f.mustExec(`INSERT INTO batches (id, owner_id, class_id, title, published, show_answers, assessment_date, assessment_source, created_at)
		VALUES ('b-undated', 't-mm', $1, '早期无日期周练', true, true, NULL, 'homework', $2)`, cls.ID, now.Add(-60*24*time.Hour))
	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ('sub-undated', 'b-undated', 's-mm', 'student_mm', '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ('qr-undated', 'sub-undated', 'q-mm-2', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', 'UNDATED_EARLY_WRONG_99', $1)`, now)
	f.mustExec(`INSERT INTO mistakes (id, owner_id, question_id, question_result_id, history_result_ids, attempt_count, title, stem_latex, student_wrong_latex, created_at, updated_at)
		VALUES ('m-undated', 's-mm', 'q-mm-2', 'qr-undated', '["qr-undated"]'::jsonb, 1, '早期无日期错题', '早期题干', 'UNDATED_EARLY_WRONG_99', $1, $1)`, now)

	// Default includeUndated=false excludes NULL assessment_date when window/from/to is active:
	strictList := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?window=quarter", nil, cS, nil))
	for _, item := range strictList {
		if item.ID == "m-undated" {
			t.Fatalf("default window=quarter (includeUndated=false) must exclude undated batch, got %+v", strictList)
		}
	}
	// includeUndated=true includes BOTH dated quarter batches AND NULL assessment_date batches in list, class view, and export!
	withUndated := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes?window=quarter&includeUndated=true", nil, cS, nil))
	if len(withUndated) != 3 {
		t.Fatalf("expected 3 mistakes with window=quarter&includeUndated=true, got %d", len(withUndated))
	}
	clsUndated := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students/s-mm/mistakes?window=quarter&includeUndated=1", nil, cT, nil))
	if len(clsUndated.Items) < 2 {
		t.Fatalf("expected class history with includeUndated=1 to include undated attempt, got %+v", clsUndated)
	}
	expUndated := f.doJSON(http.MethodPost, "/api/student/mistakes/export", map[string]any{
		"window": "quarter", "includeUndated": true, "format": "md", "includeStudentWrong": true,
	}, cS, nil)
	if expUndated.Code != http.StatusOK || !strings.Contains(expUndated.Body.String(), "UNDATED_EARLY_WRONG_99") {
		t.Fatalf("POST export with includeUndated=true missed undated batch: %d %s", expUndated.Code, expUndated.Body.String())
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_StudentGetMistakesAntiOracleFullCoverage_And_HintLeakGuardPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	now := time.Date(2027, 1, 1, 14, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-ao", "teacher_ao", "teacher", "TeacherAO!2027", false)
	f.seedUser("s-ao", "student_ao", "student", "StudentAO!2027", false)
	cS := f.loginAs("student_ao", "StudentAO!2027")

	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('cls-ao', 't-ao', '防套题班', '135791', $1)`, now)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem-ao', 'cls-ao', 's-ao', $1)`, now)

	// Questions covering:
	// 1) written kind + option_layout='in_stem_figure' (no options_json / structured_options)
	// 2) written kind + boolean answer_latex ('√')
	// 3) written kind + choice-letter answer_latex ('GH')
	// 4) written kind + long answer, but stored aiReview carries "antiOracle": true
	// 5) candidate unverified AI question with non-empty m.analysis_latex in mistakes table
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, option_layout, answer_latex, analysis_latex, answer_source, rubric, created_at, updated_at)
		VALUES
		('q-ao-fig',   't-ao', 'verified',  '数学', 'written', 5,  '图内选项题', 'in_stem_figure', 'Z',            '解析', 'official',     '[{"id":"r","step":"s","points":5}]'::jsonb, $1, $1),
		('q-ao-bool',  't-ao', 'verified',  '数学', 'written', 5,  '隐式判断题', 'auto',           '√',            '解析', 'official',     '[{"id":"r","step":"s","points":5}]'::jsonb, $1, $1),
		('q-ao-opt',   't-ao', 'verified',  '数学', 'written', 5,  '多选字母题', 'auto',           'GH',           '解析', 'official',     '[{"id":"r","step":"s","points":5}]'::jsonb, $1, $1),
		('q-ao-short', 't-ao', 'verified',  '数学', 'written', 5,  '无采分点短单值题', 'auto',     '15',           '解析', 'official',     '[]'::jsonb, $1, $1),
		('q-ao-flag',  't-ao', 'verified',  '数学', 'written', 10, '标记防套题', 'auto',           '见完整证明过程', '解析', 'official',     '[{"id":"r","step":"s","points":10}]'::jsonb, $1, $1),
		('q-ao-unver', 't-ao', 'candidate', '数学', 'written', 10, '未审校题目', 'auto',           'k',            'AI_RAW_ANAL_SECRET', 'ai_generated', '[]'::jsonb, $1, $1)
	`, now)

	// Batches: b-ao-hide (show_answers=false), b-ao-dq (free-grading draft_standard, show_answers=false), b-ao-open (show_answers=true)
	dqJSON := `{"status":"ready","questions":[{"no":"1","stemLatex":"自由定锚短值题","answerLatex":"2","analysisLatex":"DQ_UNVER_ANAL_SECRET","rubric":[]},{"no":"2","stemLatex":"自由定锚短值题2","answerLatex":"3","analysisLatex":"DQ_UNVER_ANAL_SECRET","rubric":[]}]}`
	f.mustExec(`
		INSERT INTO batches (id, owner_id, class_id, title, published, show_answers, draft_standard, created_at) VALUES
		('b-ao-hide', 't-ao', 'cls-ao', '隐藏答案批', true, false, NULL,      $1),
		('b-ao-dq',   't-ao', 'cls-ao', '自由定锚批', true, false, $2::jsonb, $1),
		('b-ao-open', 't-ao', 'cls-ao', '开放答案批', true, true,  $2::jsonb, $1)
	`, now, dqJSON)
	f.mustExec(`
		INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		('sub-ao-hide', 'b-ao-hide', 's-ao', 'stu', '[]'::jsonb, 1, 'done', $1, $1),
		('sub-ao-dq',   'b-ao-dq',   's-ao', 'stu', '[]'::jsonb, 1, 'done', $1, $1),
		('sub-ao-open', 'b-ao-open', 's-ao', 'stu', '[]'::jsonb, 1, 'done', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		('qr-ao-fig',   'sub-ao-hide', 'q-ao-fig',   0, '1', 1, '[1]'::jsonb, 'wrong',   0, 5,  'ok', 'A', $1),
		('qr-ao-bool',  'sub-ao-hide', 'q-ao-bool',  1, '2', 1, '[1]'::jsonb, 'wrong',   0, 5,  'ok', '×', $1),
		('qr-ao-opt',   'sub-ao-hide', 'q-ao-opt',   2, '3', 1, '[1]'::jsonb, 'partial', 2, 5,  'ok', 'G', $1),
		('qr-ao-short', 'sub-ao-hide', 'q-ao-short', 3, '4', 1, '[1]'::jsonb, 'wrong',   0, 5,  'ok', '12', $1),
		('qr-ao-flag',  'sub-ao-hide', 'q-ao-flag',  4, '5', 1, '[1]'::jsonb, 'wrong',   0, 10, 'ok', '略', $1),
		('qr-ao-dq',    'sub-ao-dq',   NULL,         0, '1', 1, '[1]'::jsonb, 'wrong',   0, 5,  'ok', '5', $1),
		('qr-ao-unver', 'sub-ao-open', 'q-ao-unver', 0, '1', 1, '[1]'::jsonb, 'partial', 4, 10, 'ok', 'k', $1),
		('qr-ao-dqopen','sub-ao-open', NULL,         1, '2', 1, '[1]'::jsonb, 'wrong',   0, 5,  'ok', '5', $1)
	`, now)

	corrPlain := `[{"createdAt":"2027-01-01T14:00:00.000Z","answer":"订正","aiReview":{"verdict":"correct","summary":"正确","missingPoints":[],"suggestMastered":true,"model":"m1","checkedAt":"2027-01-01T14:00:00.000Z"}}]`
	corrFlagged := `[{"createdAt":"2027-01-01T14:00:00.000Z","answer":"订正","aiReview":{"verdict":"correct","summary":"正确","missingPoints":[],"suggestMastered":true,"antiOracle":true,"model":"m1","checkedAt":"2027-01-01T14:00:00.000Z"}}]`
	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, corrections, created_at, updated_at) VALUES
		('m-ao-fig',    's-ao', 'qr-ao-fig',    'q-ao-fig',   '图内选项', '图内选项题', 'A', '', $2::jsonb, $1, $1),
		('m-ao-bool',   's-ao', 'qr-ao-bool',   'q-ao-bool',  '隐式判断', '隐式判断题', '×', '', $2::jsonb, $1, $1),
		('m-ao-opt',    's-ao', 'qr-ao-opt',    'q-ao-opt',   '多选字母', '多选字母题', 'G', '', $2::jsonb, $1, $1),
		('m-ao-short',  's-ao', 'qr-ao-short',  'q-ao-short', '短单值题', '无采分点短单值题', '12', '', $2::jsonb, $1, $1),
		('m-ao-flag',   's-ao', 'qr-ao-flag',   'q-ao-flag',  '标记防套', '标记防套题', '略', '', $3::jsonb, $1, $1),
		('m-ao-dq',     's-ao', 'qr-ao-dq',     NULL,         '自由短值', '自由定锚短值题', '5', '', $2::jsonb, $1, $1),
		('m-ao-unver',  's-ao', 'qr-ao-unver',  'q-ao-unver', '未审校题', '未审校题目', 'k', 'STALE_M_UNVER_ANAL_SECRET', $3::jsonb, $1, $1),
		('m-ao-dqopen', 's-ao', 'qr-ao-dqopen', NULL,         '开放自由', '自由定锚短值题', '5', 'STALE_M_DQ_ANAL_SECRET', $3::jsonb, $1, $1)
	`, now, corrPlain, corrFlagged)

	rr := f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("GET /api/student/mistakes: %d %s", rr.Code, rr.Body.String())
	}
	rawBody := rr.Body.String()
	// Internal "antiOracle" field MUST NEVER leak in JSON output (neither showAnswers=false nor showAnswers=true)!
	if strings.Contains(rawBody, "antiOracle") {
		t.Fatalf("GET /api/student/mistakes leaked internal antiOracle field: %s", rawBody)
	}
	// Stale m.analysis_latex on unverified AI or free-grading draft_standard MUST be suppressed even when showAnswers=true!
	for _, secret := range []string{"STALE_M_UNVER_ANAL_SECRET", "AI_RAW_ANAL_SECRET", "STALE_M_DQ_ANAL_SECRET", "DQ_UNVER_ANAL_SECRET"} {
		if strings.Contains(rawBody, secret) {
			t.Fatalf("GET /api/student/mistakes leaked unverified AI analysis %q: %s", secret, rawBody)
		}
	}

	items := decodeRec[[]classroom.StudentMistakeView](t, rr)
	byID := map[string]classroom.StudentMistakeView{}
	for _, it := range items {
		byID[it.ID] = it
	}
	for _, maskedID := range []string{"m-ao-fig", "m-ao-bool", "m-ao-opt", "m-ao-short", "m-ao-flag", "m-ao-dq"} {
		it, ok := byID[maskedID]
		if !ok || len(it.Corrections) != 1 {
			t.Fatalf("missing mistake %s: %+v", maskedID, it)
		}
		var rev struct {
			Verdict         string `json:"verdict"`
			SuggestMastered bool   `json:"suggestMastered"`
		}
		if err := json.Unmarshal(it.Corrections[0].AiReview, &rev); err != nil {
			t.Fatalf("unmarshal aiReview for %s: %v", maskedID, err)
		}
		if rev.Verdict != "partial" || rev.SuggestMastered {
			t.Fatalf("mistake %s failed anti-oracle masking: got %s", maskedID, string(it.Corrections[0].AiReview))
		}
	}

	// Verify student hint single-char ('k'), [A-H] ('GH'/'G'), and boolean ('√') leak guard + previousWrongAttempt scrubbing!
	encKey, _ := f.box.Seal("sk-teacher-ao", "prov-ao")
	f.mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, encrypted_key, shared, created_at)
		VALUES ('prov-ao', 't-ao', '私有辅导', 'openai-completions', 'https://api.example.com/v1', 'teacher-helper-v1', 'off', $1, false, $2)`, encKey, now)

	var nextHint string
	var sawAttemptInPrompt bool
	httpx.ClassroomService(f.srv).SetStudentHintHooks(f.box, nil, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		sawAttemptInPrompt = strings.Contains(req.UserPrompt, "previousWrongAttempt")
		out := map[string]any{"hint": nextHint, "nextStepHint": "分 2 种情况在第 2 步检查参数 k_1。"}
		if req.Validate != nil {
			if _, vErr := req.Validate(out); vErr != nil {
				// Simulate rogue model repeating leak even on retry so fallbackSocraticHint activates.
				return &agent.RunResult{Data: out, Meta: agent.AIMeta{InputTokens: 20, OutputTokens: 10, CostUsd: 0.001}}, nil
			}
		}
		return &agent.RunResult{Data: out, Meta: agent.AIMeta{InputTokens: 20, OutputTokens: 10, CostUsd: 0.001}}, nil
	}, nil)

	// m-ao-unver has answer_latex='k' and student_wrong_latex='k' -> previousWrongAttempt MUST be scrubbed from prompt,
	// AND hint saying "系数为 k" MUST be scrubbed, whereas "第 2 步 / 2 种情况 / k_1" is allowed!
	nextHint = "先观察第 2 步的 2 个方程，把含 k_1 的项移项整理。"
	okHintRec := f.doJSON(http.MethodPost, "/api/student/mistakes/m-ao-unver/hint", map[string]any{"step": 1}, cS, nil)
	if okHintRec.Code != http.StatusOK || sawAttemptInPrompt || !strings.Contains(okHintRec.Body.String(), "第 2 步的 2 个方程") {
		t.Fatalf("quantifier/subscript hint falsely blocked or leaked student's exact 'k' into prompt (sawAttempt=%v): %d %s",
			sawAttemptInPrompt, okHintRec.Code, okHintRec.Body.String())
	}

	for _, tc := range []struct {
		mid      string
		leakHint string
		forbid   string
	}{
		{"m-ao-unver", "化简后可得参数值为 k。", "值为 k"},
		{"m-ao-opt", "排除其他项后应选 GH。", "应选 GH"},
		{"m-ao-bool", "根据定义该命题判断为 对。", "判断为 对"},
	} {
		nextHint = tc.leakHint
		rec := f.doJSON(http.MethodPost, "/api/student/mistakes/"+tc.mid+"/hint", map[string]any{"step": 2}, cS, nil)
		if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), tc.forbid) {
			t.Fatalf("hint leak guard failed for %s (%q): %d %s", tc.mid, tc.leakHint, rec.Code, rec.Body.String())
		}
	}
}
